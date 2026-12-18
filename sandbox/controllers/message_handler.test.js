// @vitest-environment jsdom

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SessionManager } from '../core/session_manager.js';
import { MessageHandler } from './message_handler.js';
import { appendMessage } from '../render/message.js';

vi.mock('../render/message.js', () => ({
    appendMessage: vi.fn(() => ({
        addImages: vi.fn(),
        addSources: vi.fn(),
        div: document.createElement('div'),
        dispose: vi.fn(),
        finalize: vi.fn(),
        setRetryHandler: vi.fn(),
        update: vi.fn(),
    })),
}));

vi.mock('../render/context_compression.js', () => ({
    appendContextCompressionNotice: vi.fn(),
}));

vi.mock('../core/i18n.js', () => ({
    t: (key) => key,
}));

function createMessageHandlerHarness() {
    const sessionManager = new SessionManager();
    sessionManager.setSessions([
        {
            id: 'session-1',
            title: 'Hello',
            timestamp: 100,
            messages: [
                { role: 'user', text: 'Hello' },
                { role: 'ai', text: 'Persisted reply' },
            ],
        },
    ]);
    sessionManager.setCurrentId('session-1');

    const ui = {
        getChatScrollState: vi.fn(() => ({ isNearBottom: true })),
        historyDiv: document.createElement('div'),
        followStreamingContent: vi.fn(),
        scrollToBottom: vi.fn(),
        updateStatus: vi.fn(),
        setLoading: vi.fn(),
    };

    const app = {
        isGenerating: true,
        generatingSessionId: 'session-1',
        prompt: {
            isCancellationRecent: vi.fn(() => false),
            getMessageRetryOptions: vi.fn(() => ({ onRetry: vi.fn() })),
            getMessageDeleteOptions: vi.fn(() => ({ onDelete: vi.fn() })),
            forceClearGenerating: vi.fn(() => {
                app.isGenerating = false;
                app.generatingSessionId = null;
                ui.setLoading(false);
                app.sessionFlow.refreshHistoryUI();
            }),
            markGenerationActivity: vi.fn(),
        },
        sessionFlow: {
            refreshHistoryUI: vi.fn(),
        },
    };

    const handler = new MessageHandler(sessionManager, ui, {}, app);
    return { app, handler, sessionManager, ui };
}

describe('MessageHandler.handleGeminiReply', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it('shows Web stages only for the active side panel run and restores progress without a bubble', async () => {
        const { handler, app, ui, sessionManager } = createMessageHandlerHarness();
        const status = {
            action: 'GEMINI_WEB_PROGRESS',
            source: 'sidepanel',
            sessionId: 'session-1',
            stage: 'recovering',
        };
        await handler.handle({ ...status, source: 'toolbar' });
        await handler.handle({ ...status, stage: 'unknown' });
        await handler.handle({ ...status, sessionId: 'session-2' });
        app.prompt.requestId = 'current';
        await handler.handle({ ...status, requestId: 'previous' });
        status.requestId = 'current';
        expect(ui.updateStatus).not.toHaveBeenCalled();
        await handler.handle(status);
        expect(ui.updateStatus).toHaveBeenLastCalledWith('webRecovering');
        expect(app.prompt.markGenerationActivity).toHaveBeenCalledOnce();
        expect(handler.streamState.get('session-1')).toBeUndefined();
        handler.resetStream();
        expect(ui.updateStatus).toHaveBeenLastCalledWith('');
        sessionManager.setCurrentId('session-2');
        await handler.handle({ ...status, stage: 'reading' });
        expect(ui.updateStatus).toHaveBeenLastCalledWith('');
        sessionManager.setCurrentId('session-1');
        handler.restoreStreamForSession('session-1');
        expect(ui.updateStatus).toHaveBeenLastCalledWith('webReading');
        expect(appendMessage).not.toHaveBeenCalled();
        handler.handleGeminiReply({
            sessionId: 'session-1',
            status: 'error',
            text: 'Already sent',
            requestId: 'current',
            webSent: true,
            retryable: false,
        });
        expect(appendMessage.mock.calls[0].at(-1)).toMatchObject({
            webSent: true,
            retryable: false,
            isError: true,
        });
        ui.updateStatus.mockClear();
        await handler.handle(status);
        expect(ui.updateStatus).not.toHaveBeenCalled();
        expect(handler.webProgress).toBeNull();
    });

    it('renders a final reply even if storage already persisted that reply', () => {
        const { app, handler, sessionManager, ui } = createMessageHandlerHarness();

        handler.handleGeminiReply({
            action: 'GEMINI_REPLY',
            sessionId: 'session-1',
            status: 'success',
            text: 'Persisted reply',
            thoughts: 'Done thinking',
            thoughtsDurationSeconds: 2,
            context: ['conversation', 'response', 'choice'],
        });

        expect(ui.setLoading).toHaveBeenCalledWith(false);
        expect(app.sessionFlow.refreshHistoryUI).toHaveBeenCalled();
        expect(sessionManager.getCurrentSession().context).toEqual([
            'conversation',
            'response',
            'choice',
        ]);
        expect(appendMessage).toHaveBeenCalledWith(
            ui.historyDiv,
            'Persisted reply',
            'ai',
            null,
            'Done thinking',
            null,
            {
                text: 'Persisted reply',
                thoughts: 'Done thinking',
                isFinal: true,
                thoughtsDurationSeconds: 2,
                isError: false,
                errorKind: undefined,
                retryable: undefined,
                onRetry: expect.any(Function),
                onDelete: expect.any(Function),
            }
        );
    });

    it('records the final reply on the session when storage never carried it', () => {
        const { handler, sessionManager } = createMessageHandlerHarness();
        const session = sessionManager.getCurrentSession();
        session.messages.pop();

        handler.handleGeminiReply({
            action: 'GEMINI_REPLY',
            sessionId: 'session-1',
            status: 'success',
            text: 'Live reply',
            thoughts: 'Long thinking',
            thoughtsDurationSeconds: 12,
            sources: [{ url: 'https://example.test' }],
            historySaved: false,
        });

        expect(session.messages.at(-1)).toMatchObject({
            role: 'ai',
            text: 'Live reply',
            thoughts: 'Long thinking',
            thoughtsDurationSeconds: 12,
            sources: [{ url: 'https://example.test' }],
        });
    });

    it('keeps cancelled replies out of the session record', () => {
        const { handler, sessionManager } = createMessageHandlerHarness();
        const session = sessionManager.getCurrentSession();
        session.messages.pop();

        handler.handleGeminiReply({
            action: 'GEMINI_REPLY',
            sessionId: 'session-1',
            status: 'cancelled',
            text: 'Request cancelled.',
        });

        expect(session.messages).toHaveLength(1);
    });

    it('warns when the reply could not be saved to chat history', () => {
        const { handler, ui } = createMessageHandlerHarness();
        ui.updateStatus = vi.fn();

        handler.handleGeminiReply({
            action: 'GEMINI_REPLY',
            sessionId: 'session-1',
            status: 'success',
            text: 'Persisted reply',
            historySaved: false,
        });

        expect(ui.updateStatus).toHaveBeenCalledWith('historyNotSaved');
    });

    it('does not append a duplicate final reply after storage already rendered it', () => {
        const { handler, sessionManager } = createMessageHandlerHarness();
        sessionManager.getCurrentSession().messages[1].thoughts = 'Done thinking';
        handler.markSessionRenderedFromStorage('session-1', 2);

        handler.handleGeminiReply({
            action: 'GEMINI_REPLY',
            sessionId: 'session-1',
            status: 'success',
            text: 'Persisted reply',
            thoughts: 'Done thinking',
            thoughtsDurationSeconds: 2,
            context: ['conversation', 'response', 'choice'],
        });

        expect(sessionManager.getCurrentSession().context).toEqual([
            'conversation',
            'response',
            'choice',
        ]);
        expect(appendMessage).not.toHaveBeenCalled();
    });

    it('does not append a duplicate image-only reply after storage already rendered it', () => {
        const { handler, sessionManager } = createMessageHandlerHarness();
        const generatedImages = [
            { url: 'https://lh3.googleusercontent.com/generated-1' },
            { url: 'https://lh3.googleusercontent.com/generated-2' },
        ];
        sessionManager.getCurrentSession().messages[1] = {
            role: 'ai',
            text: '',
            generatedImages,
        };
        handler.markSessionRenderedFromStorage('session-1', 2);

        handler.handleGeminiReply({
            action: 'GEMINI_REPLY',
            sessionId: 'session-1',
            status: 'success',
            text: '',
            images: generatedImages,
        });

        expect(appendMessage).not.toHaveBeenCalled();
    });

    it('removes the streaming bubble instead of adding duplicate images after storage already rendered it', () => {
        const { handler, sessionManager, ui } = createMessageHandlerHarness();
        const generatedImages = [{ url: 'https://lh3.googleusercontent.com/generated-1' }];
        sessionManager.getCurrentSession().messages[1] = {
            role: 'ai',
            text: '',
            generatedImages,
        };
        handler.markSessionRenderedFromStorage('session-1', 2);

        handler.handleStreamUpdate({
            action: 'GEMINI_STREAM_UPDATE',
            sessionId: 'session-1',
            text: '',
        });
        const streamingController = appendMessage.mock.results[0].value;
        ui.historyDiv.appendChild(streamingController.div);

        handler.handleGeminiReply({
            action: 'GEMINI_REPLY',
            sessionId: 'session-1',
            status: 'success',
            text: '',
            images: generatedImages,
        });

        expect(streamingController.addImages).not.toHaveBeenCalled();
        expect(streamingController.dispose).toHaveBeenCalled();
        expect(ui.historyDiv.contains(streamingController.div)).toBe(false);
    });

    it('ignores replies for non-generating sessions', () => {
        const { handler } = createMessageHandlerHarness();

        handler.handleGeminiReply({
            action: 'GEMINI_REPLY',
            sessionId: 'other-session',
            status: 'success',
            text: 'Wrong reply',
        });

        expect(appendMessage).not.toHaveBeenCalled();
    });

    it('hands the regenerate handler to a finalized streaming reply', () => {
        const { app, handler, sessionManager } = createMessageHandlerHarness();
        const session = sessionManager.getCurrentSession();
        session.messages.pop();
        session.messages.push({ role: 'user', text: 'Hello again' });

        const finalize = vi.fn();
        const setRetryHandler = vi.fn();
        handler.streamingBubble = {
            div: document.createElement('div'),
            dispose: vi.fn(),
            finalize,
            setRetryHandler,
        };
        handler.streamingBubbleSessionId = 'session-1';

        handler.handleGeminiReply({
            action: 'GEMINI_REPLY',
            sessionId: 'session-1',
            status: 'success',
            text: 'Streamed answer',
        });

        expect(finalize).toHaveBeenCalledWith('Streamed answer', undefined, {
            thoughtsDurationSeconds: undefined,
        });
        expect(setRetryHandler).toHaveBeenCalledWith(expect.any(Function));
        expect(app.prompt.forceClearGenerating).toHaveBeenCalledWith({ keepStream: true });

        // The handler regenerates by resending the user turn above the reply.
        const [retry] = setRetryHandler.mock.calls[0];
        expect(retry).toBeTypeOf('function');
    });

    it('does not remove a newer streaming bubble when a late reply arrives for an old session', () => {
        const { app, handler } = createMessageHandlerHarness();
        app.isGenerating = true;
        app.generatingSessionId = 'session-2';

        const bubbleDiv = document.createElement('div');
        const dispose = vi.fn();
        handler.streamingBubble = { div: bubbleDiv, dispose };
        handler.streamingBubbleSessionId = 'session-2';

        handler.handleGeminiReply({
            action: 'GEMINI_REPLY',
            sessionId: 'session-1',
            status: 'cancelled',
            text: 'Old run cancelled',
        });

        expect(dispose).not.toHaveBeenCalled();
        expect(handler.streamingBubble).not.toBeNull();
        expect(handler.streamingBubbleSessionId).toBe('session-2');
    });

    it('removes a dangling bubble only for a late reply of the same idle session', () => {
        const { app, handler, ui } = createMessageHandlerHarness();
        app.isGenerating = false;
        app.generatingSessionId = null;

        const bubbleDiv = document.createElement('div');
        ui.historyDiv.appendChild(bubbleDiv);
        const dispose = vi.fn(() => bubbleDiv.remove());
        handler.streamingBubble = { div: bubbleDiv, dispose };
        handler.streamingBubbleSessionId = 'session-1';

        handler.handleGeminiReply({
            action: 'GEMINI_REPLY',
            sessionId: 'session-1',
            status: 'cancelled',
            text: 'Cancelled',
        });

        expect(dispose).toHaveBeenCalled();
        expect(handler.streamingBubble).toBeNull();
        expect(handler.streamingBubbleSessionId).toBeNull();
    });
});

describe('MessageHandler.handleStreamUpdate', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it('keeps consumed tool call JSON out of the assistant markdown stream', () => {
        const { handler } = createMessageHandlerHarness();
        const streamedText = `{
  "tool": "fill",
  "args": {
    "uid": "1_43",
    "value": "168168\\n518518"
  }
}
\`\`\`\`\`\`json
{
  "tool": "click",
  "args": {
    "uid": "1_44"
  }
}
\`\`\`\`\`\`json
{
  "tool": "take_snapshot",
  "args": {}
}
\`\`\`对于六位纯数字的 .xyz 域名，价格通常很便宜。`;

        handler.handleStreamUpdate({
            action: 'GEMINI_STREAM_UPDATE',
            sessionId: 'session-1',
            text: streamedText,
        });

        const controller = appendMessage.mock.results[0].value;
        expect(controller.update).toHaveBeenLastCalledWith(
            '对于六位纯数字的 .xyz 域名，价格通常很便宜。',
            undefined,
            { isStreaming: true }
        );
    });

    it('does not flash a JSON code block for early streaming tool-call prefixes', () => {
        const { handler } = createMessageHandlerHarness();

        handler.handleStreamUpdate({
            action: 'GEMINI_STREAM_UPDATE',
            sessionId: 'session-1',
            text: '```json\n{',
        });

        const controller = appendMessage.mock.results[0].value;
        expect(controller.update).toHaveBeenLastCalledWith('', undefined, { isStreaming: true });
    });

    it('finalizes intermediate tool-call text without a copy button and keeps thoughts', () => {
        const { handler } = createMessageHandlerHarness();

        handler.handleStreamUpdate({
            action: 'GEMINI_STREAM_UPDATE',
            sessionId: 'session-1',
            text: '好的，我先检查一下配置状态。\n```json\n{"tool":"get_config_info","args":{}}',
            thoughts: '需要先调用配置工具。',
        });

        const controller = appendMessage.mock.results[0].value;
        handler.handleToolCallStatusMessage({
            action: 'TOOL_CALL_STATUS_MESSAGE',
            sessionId: 'session-1',
            toolName: 'get_config_info',
            status: 'running',
            toolCallText: '{"tool":"get_config_info","args":{}}',
        });

        expect(controller.finalize).toHaveBeenCalledWith(
            '好的，我先检查一下配置状态。',
            '需要先调用配置工具。',
            { suppressCopy: true }
        );
    });

    it('keeps native streaming prose when a tool status replaces the bubble', () => {
        const { handler } = createMessageHandlerHarness();

        handler.handleStreamUpdate({
            action: 'GEMINI_STREAM_UPDATE',
            sessionId: 'session-1',
            text: `并行调用两边都成功了，继续加压测一轮。
<||DSML|| calls>
<||DSML|| invoke name="get_page_errors">
</||DSML|| invoke>
</||DSML|| calls>`,
            thoughts: '已深度思考',
        });

        const controller = appendMessage.mock.results[0].value;
        handler.handleToolCallStatusMessage({
            action: 'TOOL_CALL_STATUS_MESSAGE',
            sessionId: 'session-1',
            toolName: 'get_page_errors',
            status: 'running',
            toolCallText: '{}',
        });

        expect(controller.finalize).toHaveBeenCalledWith(
            '并行调用两边都成功了，继续加压测一轮。',
            '已深度思考',
            { suppressCopy: true }
        );
    });

    it('keeps native function-call arguments when the stream has no text tool call', () => {
        const { handler } = createMessageHandlerHarness();
        const nativeArgs = '{\n  "level": "all",\n  "limit": 20\n}';

        handler.handleToolCallStatusMessage({
            action: 'TOOL_CALL_STATUS_MESSAGE',
            sessionId: 'session-1',
            toolName: 'get_console_logs',
            status: 'running',
            toolCallText: nativeArgs,
        });

        expect(appendMessage).toHaveBeenCalledWith(
            expect.anything(),
            expect.anything(),
            'user',
            null,
            null,
            null,
            expect.objectContaining({ toolCallText: nativeArgs })
        );
    });

    it('stores native tool ids on the optimistic tool-output row', () => {
        const { handler, sessionManager } = createMessageHandlerHarness();

        handler.handleToolOutputMessage({
            action: 'TOOL_OUTPUT_MESSAGE',
            sessionId: 'session-1',
            toolName: 'get_console_logs',
            text: 'log line',
            toolCallText: '{}',
            toolCallId: 'call_1',
            step: 1,
        });

        const row = sessionManager.getCurrentSession().messages.at(-1);
        expect(row).toMatchObject({
            kind: 'tool-output',
            toolCallId: 'call_1',
            toolOutput: 'log line',
        });
    });

    it('updates an existing tool status card for progress phases instead of appending duplicates', () => {
        const { handler, ui } = createMessageHandlerHarness();
        appendMessage.mockImplementationOnce(
            (container, text, role, attachment, thoughts, sources, options) => {
                const div = document.createElement('div');
                if (options.toolStatusKey) div.dataset.toolStatusKey = options.toolStatusKey;
                const controller = {
                    div,
                    dispose: vi.fn(),
                    finalize: vi.fn(),
                    update: vi.fn(),
                };
                div.__messageController = controller;
                container.appendChild(div);
                return controller;
            }
        );

        handler.handleToolCallStatusMessage({
            action: 'TOOL_CALL_STATUS_MESSAGE',
            sessionId: 'session-1',
            statusKey: 'session-1|click|local:1',
            toolName: 'click',
            status: 'running',
            text: 'Preparing the controlled tab and debugger session...',
            phase: 'prepare',
            toolCallText: '{"tool":"click","args":{"uid":"1_2"}}',
        });
        const controller = appendMessage.mock.results[0].value;

        handler.handleToolCallStatusMessage({
            action: 'TOOL_CALL_STATUS_MESSAGE',
            sessionId: 'session-1',
            statusKey: 'session-1|click|local:1',
            toolName: 'click',
            status: 'running',
            text: 'Running click...',
            phase: 'execute',
            toolCallText: '{"tool":"click","args":{"uid":"1_2"}}',
        });

        expect(appendMessage).toHaveBeenCalledTimes(1);
        expect(ui.historyDiv.querySelectorAll('[data-tool-status-key]')).toHaveLength(1);
        expect(controller.update).toHaveBeenCalledWith(
            'Running click...',
            null,
            expect.objectContaining({
                toolStatus: 'running',
            })
        );
    });

    it.each([
        'GEMINI_REPLY',
        'GEMINI_STREAM_UPDATE',
        'GEMINI_CONTEXT_STATUS',
        'TOOL_OUTPUT_MESSAGE',
        'TOOL_CALL_STATUS_MESSAGE',
        'AGENT_INTERMEDIATE_MESSAGE',
    ])('ignores an earlier %s in the same chat', async (action) => {
        const { app, handler } = createMessageHandlerHarness();
        app.prompt.requestId = 'current';
        for (const requestId of ['earlier', undefined]) {
            await handler.handle({
                action,
                requestId,
                sessionId: 'session-1',
                status: 'cancelled',
                text: 'stale',
            });
        }
        expect(app.prompt.forceClearGenerating).not.toHaveBeenCalled();
        expect(app.prompt.markGenerationActivity).not.toHaveBeenCalled();
        expect(appendMessage).not.toHaveBeenCalled();
        expect(handler.streamState.get('session-1')).toBeUndefined();
    });
});
