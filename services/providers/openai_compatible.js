import { debugLog } from '../../shared/logging/debug.js';
import { toOpenAIResponsesTools } from '../../shared/tools/tool_definitions.js';
import { stripToolCallMarkup } from '../../shared/text/tool_call_text.js';
import { assertCurrentAttachmentsSupported } from './shared/attachments.js';
import { normalizeBaseUrl } from './shared/urls.js';
import {
    PROTECTED_CHAT_KEYS,
    PROTECTED_RESPONSES_KEYS,
    buildChatMessages,
    buildResponsesInput,
    hasImageAttachmentsInRequest,
    isAutoThinkingLevel,
    mergeUserHeaders,
    mergeUserPayload,
    parseToolArguments,
    shouldReplayReasoningContent,
} from './openai_payloads.js';
import {
    extractContentText,
    extractReasoningSummaryFromCompletedResponse,
    extractReasoningSummaryFromResponseItem,
    extractSourcesFromAnnotation,
    extractSourcesFromResponseItem,
    extractTextFromCompletedResponse,
} from './openai_response_extractors.js';
import { fetchApiStream, readApiStream } from './sse.js';
import { assertNonEmptyResponse, throwIfTruncated } from './shared/finish_reason.js';

function isXAIBaseUrl(baseUrl) {
    try {
        const hostname = new URL(baseUrl).hostname.toLowerCase();
        return hostname === 'x.ai' || hostname.endsWith('.x.ai');
    } catch {
        return false;
    }
}

function extractReasoningText(container) {
    if (!container) return '';
    if (typeof container.reasoning_content === 'string') return container.reasoning_content;
    if (typeof container.reasoning === 'string') return container.reasoning;
    if (!Array.isArray(container.reasoning_details)) return '';

    return container.reasoning_details
        .map((detail) => detail?.text || detail?.summary || '')
        .filter(Boolean)
        .join('');
}

function mergeChatText(previous, delta, message) {
    const streamed = previous + (typeof delta === 'string' ? delta : '');
    return typeof message === 'string' && message.startsWith(streamed) ? message : streamed;
}

/**
 * Sends a message using an OpenAI Compatible API.
 */
export async function sendOpenAIMessage(
    prompt,
    systemInstruction,
    history,
    config,
    files,
    signal,
    onUpdate
) {
    let { baseUrl, apiKey, model } = config;

    if (!baseUrl) throw new Error('Base URL is missing.');
    if (!model) throw new Error('Model ID is missing.');

    baseUrl = normalizeBaseUrl(baseUrl);
    const useResponsesApi = config?.useResponsesApi === true;
    const webSearch = config?.webSearch === true;
    assertCurrentAttachmentsSupported(files);
    if (useResponsesApi) {
        return sendOpenAIResponsesMessage(
            prompt,
            systemInstruction,
            history,
            { ...config, baseUrl, apiKey, model },
            files,
            signal,
            onUpdate
        );
    }

    const url = `${baseUrl}/chat/completions`;

    const payload = {
        model: model,
        messages: buildChatMessages(prompt, systemInstruction, history, files, {
            replayReasoningContent: shouldReplayReasoningContent({ baseUrl, model }),
        }),
        stream: true,
    };

    if (config.reasoningEffort && !isAutoThinkingLevel(config.reasoningEffort)) {
        payload.reasoning_effort = config.reasoningEffort;
    }

    const chatTools = Array.isArray(config.toolSchemas)
        ? config.toolSchemas.map((schema) => ({ type: 'function', function: schema }))
        : Array.isArray(config.tools)
          ? config.tools
          : [];
    if (chatTools.length > 0) {
        payload.tools = chatTools;
        payload.tool_choice = config.toolChoice || 'auto';
    }

    if (webSearch) {
        payload.web_search_options = {};
    }
    mergeUserPayload(payload, config.chatPayload, PROTECTED_CHAT_KEYS);

    const headers = {
        'Content-Type': 'application/json',
    };

    if (apiKey) {
        headers['Authorization'] = `Bearer ${apiKey}`;
    }
    mergeUserHeaders(headers, config.headers);

    const webSearchLabel = webSearch ? ' with Chat web search' : '';
    debugLog(`[OpenAI Compatible] Requesting ${model} at ${url}${webSearchLabel}...`);

    const response = await fetchApiStream(url, {
        method: 'POST',
        headers: headers,
        body: JSON.stringify(payload),
        signal,
    });

    const sources = [];
    const seenSourceUrls = new Set();
    let fullText = '';
    // Reasoning arrives on provider-specific fields (reasoning_content / reasoning /
    // reasoning_details), not the OpenAI `content` field.
    let fullThoughts = '';
    let finishReason = null;
    const toolCallsByIndex = new Map();

    const appendToolCallDeltas = (calls) => {
        if (!Array.isArray(calls)) return;
        for (const call of calls) {
            if (!call || typeof call !== 'object') continue;
            const key = Number.isInteger(call.index)
                ? call.index
                : typeof call.id === 'string' && call.id
                  ? call.id
                  : 0;
            const current = toolCallsByIndex.get(key) || {
                id: null,
                name: '',
                arguments: '',
            };
            if (typeof call.id === 'string' && call.id) current.id = call.id;
            if (typeof call.function?.name === 'string' && call.function.name) {
                const incomingName = call.function.name;
                if (!current.name || incomingName.startsWith(current.name)) {
                    current.name = incomingName;
                } else {
                    current.name += incomingName;
                }
            }
            if (typeof call.function?.arguments === 'string') {
                current.arguments += call.function.arguments;
            }
            toolCallsByIndex.set(key, current);
        }
    };

    await readApiStream(
        response,
        (streamEvent) => {
            if (streamEvent.choices && streamEvent.choices.length > 0) {
                const choice = streamEvent.choices[0];
                finishReason = finishReason || choice.finish_reason || null;
                const delta = choice.delta || {};
                appendToolCallDeltas(delta.tool_calls);
                appendToolCallDeltas(choice.message?.tool_calls);

                // Servers that ignore `stream: true` send the whole answer on
                // `choice.message` instead of deltas.
                const text = mergeChatText(
                    fullText,
                    extractContentText(delta),
                    extractContentText(choice.message || {})
                );
                const reasoning = mergeChatText(
                    fullThoughts,
                    extractReasoningText(delta),
                    extractReasoningText(choice.message)
                );
                if (text !== fullText || reasoning !== fullThoughts) {
                    fullText = text;
                    fullThoughts = reasoning;
                    onUpdate(fullText, fullThoughts);
                }

                if (Array.isArray(delta.annotations)) {
                    delta.annotations.forEach((annotation) =>
                        extractSourcesFromAnnotation(annotation, sources, seenSourceUrls)
                    );
                }

                if (Array.isArray(choice.message?.annotations)) {
                    choice.message.annotations.forEach((annotation) =>
                        extractSourcesFromAnnotation(annotation, sources, seenSourceUrls)
                    );
                }
            }
        },
        signal
    );

    const functionCalls = Array.from(toolCallsByIndex.values())
        .filter((call) => call.name.trim())
        .map((call, index) => ({
            id: call.id || `call_${index + 1}`,
            name: call.name.trim(),
            args: parseToolArguments(call.arguments),
        }));

    throwIfTruncated(finishReason);
    if (functionCalls.length === 0) {
        assertNonEmptyResponse(fullText, fullThoughts);
    }

    return {
        text: stripToolCallMarkup(fullText),
        thoughts: fullThoughts || null,
        sources,
        images: [],
        context: null,
        functionCalls,
    };
}

async function sendOpenAIResponsesMessage(
    prompt,
    systemInstruction,
    history,
    config,
    files,
    signal,
    onUpdate
) {
    const { baseUrl, apiKey, model } = config;
    const url = `${baseUrl}/responses`;
    const hasImages = hasImageAttachmentsInRequest(history, files);
    const payload = {
        model,
        input: buildResponsesInput(prompt, history, files),
        stream: true,
    };

    if (hasImages && isXAIBaseUrl(baseUrl)) {
        payload.store = false;
    }

    const responsesTools = Array.isArray(config.toolSchemas)
        ? toOpenAIResponsesTools(config.toolSchemas)
        : [];
    if (config.webSearch === true) {
        responsesTools.push({ type: 'web_search' });
        payload.include = ['web_search_call.action.sources'];
    }
    if (responsesTools.length > 0) {
        payload.tools = responsesTools;
    }

    if (systemInstruction) {
        payload.instructions = systemInstruction;
    }

    if (config.reasoningEffort && !isAutoThinkingLevel(config.reasoningEffort)) {
        payload.reasoning = {
            effort: config.reasoningEffort,
            summary: 'detailed',
        };
    }
    mergeUserPayload(payload, config.responsesPayload, PROTECTED_RESPONSES_KEYS);

    const headers = {
        'Content-Type': 'application/json',
    };

    if (apiKey) {
        headers['Authorization'] = `Bearer ${apiKey}`;
    }
    mergeUserHeaders(headers, config.headers);

    const webSearchLabel = config.webSearch === true ? ' with web search' : '';
    debugLog(`[OpenAI Responses] Requesting ${model} at ${url}${webSearchLabel}...`);

    const response = await fetchApiStream(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        signal,
    });

    const sources = [];
    const seenSourceUrls = new Set();
    let fullText = '';
    let fullThoughts = '';
    const functionCallItems = new Map();

    const collectFunctionCallItem = (item) => {
        if (!item || item.type !== 'function_call') return;
        const key = item.call_id || item.id;
        if (key) functionCallItems.set(key, item);
    };

    await readApiStream(
        response,
        (streamEvent) => {
            if (
                streamEvent.type === 'response.cancelled' ||
                streamEvent.response?.status === 'cancelled'
            ) {
                throw new Error('Response cancelled by the provider.');
            }
            if (
                streamEvent.type === 'response.incomplete' ||
                streamEvent.response?.status === 'incomplete'
            ) {
                const reason = streamEvent.response?.incomplete_details?.reason;
                throwIfTruncated(reason);
                throw new Error(`Response incomplete${reason ? `: ${reason}` : '.'}`);
            }

            if (streamEvent.type === 'response.output_text.delta' && streamEvent.delta) {
                fullText += streamEvent.delta;
                onUpdate(fullText, fullThoughts);
                return;
            }

            if (
                (streamEvent.type === 'response.reasoning_summary_text.delta' ||
                    streamEvent.type === 'response.reasoning_text.delta') &&
                streamEvent.delta
            ) {
                fullThoughts += streamEvent.delta;
                onUpdate(fullText, fullThoughts);
                return;
            }

            if (
                (streamEvent.type === 'response.reasoning_summary_text.done' ||
                    streamEvent.type === 'response.reasoning_text.done') &&
                streamEvent.text &&
                !fullThoughts
            ) {
                fullThoughts = streamEvent.text;
                onUpdate(fullText, fullThoughts);
                return;
            }

            if (streamEvent.type === 'response.output_text.annotation.added') {
                extractSourcesFromAnnotation(streamEvent.annotation, sources, seenSourceUrls);
                return;
            }

            if (streamEvent.type === 'response.output_item.done') {
                collectFunctionCallItem(streamEvent.item);
                extractSourcesFromResponseItem(streamEvent.item, sources, seenSourceUrls);
                if (!fullThoughts) {
                    const completedThoughts = extractReasoningSummaryFromResponseItem(
                        streamEvent.item
                    );
                    if (completedThoughts) {
                        fullThoughts = completedThoughts;
                        onUpdate(fullText, fullThoughts);
                    }
                }
                return;
            }

            if (streamEvent.type === 'response.completed' && streamEvent.response) {
                streamEvent.response.output?.forEach((item) => {
                    collectFunctionCallItem(item);
                    extractSourcesFromResponseItem(item, sources, seenSourceUrls);
                });
                // A compatible relay may omit an intermediate delta. Restore
                // the complete snapshot without shortening a longer stream.
                const summary = extractReasoningSummaryFromCompletedResponse(streamEvent.response);
                if (summary.length > fullThoughts.length) fullThoughts = summary;
                const completed = extractTextFromCompletedResponse(streamEvent.response);
                if (completed.length > fullText.length) fullText = completed;
                onUpdate(fullText, fullThoughts);
            }
        },
        signal
    );

    const functionCalls = Array.from(functionCallItems.values())
        .filter((item) => typeof item.name === 'string' && item.name.trim())
        .map((item, index) => ({
            id: item.call_id || item.id || `call_${index + 1}`,
            name: item.name.trim(),
            args: parseToolArguments(item.arguments),
        }));

    if (functionCalls.length === 0) {
        assertNonEmptyResponse(fullText, fullThoughts);
    }

    return {
        text: fullText,
        thoughts: fullThoughts || null,
        sources,
        images: [],
        context: null,
        functionCalls,
    };
}
