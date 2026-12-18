import { renderContent } from './content.js';
import { cleanupLiveArtifacts } from './artifacts.js';
import { createCopyButton } from './copy_button.js';
import { createMessageEditControl } from './message_edit.js';
import { createGeneratedImagesGrid, createUserImagesGrid } from './message_media.js';
import { getMessageSpacingKind, isToolMessageKind, syncMessageSpacing } from './message_spacing.js';
import { cleanupStructuredSourceText, createSourcesElement } from './sources.js';
import { createThoughtsBlock } from './thoughts_block.js';
import { t } from '../core/i18n.js';
import { hasDisplayableText } from '../core/displayable_content.js';
import { createActionButton, createMessageRow } from './message_row.js';
import { TemplateIcons } from '../ui/templates/icons.js';

const ASSISTANT_AVATAR_SRC = new URL('../../assets/icons/nexus.svg', import.meta.url).href;

// An update may change the tool card while leaving its text untouched. Only
// these fields can change after the row has been associated with a tool call.
const TOOL_UPDATE_FIELDS = [
    'toolStatus',
    'isCollapsed',
    'toolCallText',
    'callIndex',
    'callCount',
    'toolDurationMs',
    'toolStartedAt',
    'toolCompletedAt',
    'toolPhase',
];

function applyStreamOptions(options, state) {
    if (state.isStreaming !== undefined) options.isStreaming = state.isStreaming === true;
    if (state.isFinal !== undefined) options.isFinal = state.isFinal === true;
}

// A single row owns its content and resources across initial render, streamed
// updates, finalization and late arrivals of generated images or sources.
export function appendMessage(
    container,
    text,
    role,
    attachment = null,
    thoughts = null,
    sources = null,
    options = {}
) {
    const isToolMessage = isToolMessageKind(options.kind);
    const renderRole = isToolMessage ? options.kind : role;
    const { messageElement, contentHost, actions } = createMessageRow(role, options, isToolMessage);
    let currentText = text || '';
    let currentThoughts = thoughts || '';
    let currentSources = Array.isArray(sources) ? sources : [];
    let visibleText;
    let disposed = false;

    let contentDiv = null;
    let thoughtsController = null;
    let sourcesDiv = null;
    let editController = null;
    let copyButton = null;
    let retryBtn = null;

    function renderMessageContent({ skipUnchanged = false } = {}) {
        if (!contentDiv) return;
        const displayText =
            renderRole === 'ai'
                ? cleanupStructuredSourceText(currentText, currentSources)
                : currentText;
        if (skipUnchanged && visibleText === displayText) return;
        visibleText = displayText;
        contentDiv.hidden = renderRole === 'ai' && !hasDisplayableText(displayText);
        if (!contentDiv.hidden) {
            renderContent(contentDiv, displayText, renderRole, options);
        } else if (contentDiv.hasChildNodes()) {
            cleanupLiveArtifacts(contentDiv);
            contentDiv.replaceChildren();
        }
    }

    function getSpacingKind() {
        return getMessageSpacingKind({
            kind: options.kind,
            role,
            thoughts: currentThoughts,
            visibleText,
        });
    }

    function syncCompactSpacing({ skipNext = false } = {}) {
        syncMessageSpacing(container, messageElement, getSpacingKind, { skipNext });
    }

    function syncCopyButton() {
        if (!actions) return;
        const canCopy = options.suppressCopy !== true && hasDisplayableText(visibleText);
        if (canCopy && !copyButton) {
            copyButton = createCopyButton(() => visibleText);
            actions.prepend(copyButton);
        } else if (!canCopy && copyButton) {
            copyButton.remove();
            copyButton = null;
        }
    }

    function deleteMessage() {
        if (typeof options.onDelete === 'function') {
            options.onDelete(messageElement);
            return;
        }
        const previous = messageElement.previousElementSibling;
        const next = messageElement.nextElementSibling;
        dispose();
        messageElement.remove();
        previous?.__messageController?.syncCompactSpacing?.();
        next?.__messageController?.syncCompactSpacing?.();
    }

    function retryMessage() {
        if (retryBtn?.disabled) return;
        if (typeof options.onRetry === 'function') options.onRetry(messageElement, currentText);
    }

    function mountActions() {
        if (!actions) return;
        syncCopyButton();
        if (role === 'user' && typeof options.onEdit === 'function') {
            editController = createMessageEditControl({
                messageEl: messageElement,
                contentEl: contentDiv,
                editorHost: contentHost,
                getCopyButton: () => copyButton,
                getCurrentText: () => currentText,
                onEdit: options.onEdit,
            });
            actions.appendChild(editController.button);
        }
        if (role === 'ai' && !options.webSent && options.retryable !== false) {
            retryBtn = createActionButton(
                'retry-btn',
                t('retryButtonTitle'),
                TemplateIcons.REFRESH,
                retryMessage
            );
            actions.appendChild(retryBtn);
        }
        actions.appendChild(
            createActionButton('delete-btn', t('delete'), TemplateIcons.TRASH, deleteMessage)
        );
    }

    function mountSources() {
        sourcesDiv = createSourcesElement(currentSources);
        if (sourcesDiv) contentHost.appendChild(sourcesDiv);
    }

    function mountContent() {
        if (role === 'user' && attachment) {
            const grid = createUserImagesGrid(attachment);
            if (grid) contentHost.appendChild(grid);
        }
        if (role === 'ai') {
            thoughtsController = createThoughtsBlock(currentThoughts, options);
            contentHost.appendChild(thoughtsController.root);
            thoughtsController.update(undefined, {
                isStreaming: options.isStreaming,
                isFinal: options.isFinal,
            });
        }
        contentDiv = document.createElement('div');
        contentDiv.className = 'msg-content';
        if (options.isError) showError();
        renderMessageContent();
        contentHost.appendChild(contentDiv);
        if (role === 'ai') {
            if (currentSources.length) mountSources();
            const grid = createGeneratedImagesGrid(attachment);
            if (grid) contentHost.appendChild(grid);
        }
        mountActions();
    }

    // A missing text field leaves the current answer in place. Empty text clears it.
    function updateText(newText, state, needsRender) {
        if (newText === undefined) return;
        currentText = newText;
        if (state.suppressCopy !== undefined) options.suppressCopy = state.suppressCopy === true;
        if (needsRender) renderMessageContent();
        syncCopyButton();
    }

    function updateThoughts(newThoughts, state) {
        if (newThoughts !== undefined) currentThoughts = newThoughts || '';
        thoughtsController?.update(newThoughts, state);
        syncCompactSpacing();
    }

    function update(newText, newThoughts, state = {}) {
        if (disposed) return;
        const becameFinal = state.isFinal === true && !options.isFinal;
        applyStreamOptions(options, state);
        if (newText !== undefined) {
            for (const key of TOOL_UPDATE_FIELDS) {
                if (state[key] !== undefined) options[key] = state[key];
            }
        }
        const needsRender = isToolMessage || becameFinal || newText !== currentText;
        updateText(newText, state, needsRender);
        updateThoughts(newThoughts, {
            ...state,
            hasDisplayableText: hasDisplayableText(visibleText),
        });
    }

    function finalize(newText, newThoughts, state = {}) {
        if (disposed) return;
        options.isStreaming = false;
        options.isFinal = true;
        // Final diagram previews must resolve deferred errors even for identical text.
        updateText(newText, state, true);
        if (Number.isFinite(state.thoughtsDurationSeconds)) {
            thoughtsController?.setDurationSeconds(state.thoughtsDurationSeconds);
        }
        updateThoughts(newThoughts, { isFinal: true });
    }

    function dispose({ cleanupArtifacts = true } = {}) {
        if (disposed) return;
        disposed = true;
        thoughtsController?.dispose();
        editController?.cancel();
        if (cleanupArtifacts) cleanupLiveArtifacts(messageElement);
    }

    function addImages(images) {
        if (disposed || !Array.isArray(images) || !images.length) return;
        if (contentHost.querySelector('.generated-images-grid')) return;
        const grid = createGeneratedImagesGrid(images);
        if (grid) contentHost.appendChild(grid);
    }

    function addSources(sourceList) {
        if (disposed || sourcesDiv || !Array.isArray(sourceList) || !sourceList.length) return;
        currentSources = sourceList;
        renderMessageContent({ skipUnchanged: true });
        syncCopyButton();
        syncCompactSpacing();
        mountSources();
    }

    function showError() {
        contentDiv?.classList.add('msg-content-error');
        messageElement.classList.add('msg-error');
    }

    function markError(errorKindOrOptions, retryable, meta = {}) {
        const errorOptions =
            errorKindOrOptions && typeof errorKindOrOptions === 'object'
                ? errorKindOrOptions
                : null;
        const errorKind = errorOptions ? undefined : errorKindOrOptions;
        const webSent = errorOptions?.webSent === true || meta.webSent === true;
        options.isError = true;
        if (errorKind !== undefined) options.errorKind = errorKind;
        if (webSent) {
            options.webSent = true;
            options.retryable = false;
        }
        if (retryable === false || webSent) {
            options.retryable = false;
            options.onRetry = null;
            retryBtn?.remove();
            retryBtn = null;
        }
        showError();
    }

    // An empty streaming bubble still needs a host for its first token.
    if (currentText || currentThoughts || role === 'ai' || role === 'user') mountContent();
    container.appendChild(messageElement);
    syncCompactSpacing();
    // Bulk history restore chooses one scroll position after all rows are mounted.
    if (options.autoScroll !== false) {
        setTimeout(() => {
            if (disposed || messageElement.parentNode !== container) return;
            container.scrollTo({ top: messageElement.offsetTop - 20, behavior: 'smooth' });
        }, 10);
    }
    const controller = {
        div: messageElement,
        update,
        finalize,
        syncCompactSpacing,
        getThoughtsDurationSeconds: () => thoughtsController?.getDurationSeconds() ?? null,
        // Streaming bubbles are created before the reply row exists, so the
        // regenerate handler is attached when the reply is finalized. The button
        // reads options.onRetry on click, so setting it later is enough.
        setRetryHandler: (handler) => {
            options.onRetry = typeof handler === 'function' ? handler : null;
            if (retryBtn) retryBtn.disabled = typeof handler !== 'function';
        },
        dispose,
        addImages,
        addSources,
        markError,
    };
    messageElement.__messageController = controller;
    return controller;
}

export function createMessageActionRail(role, { onEdit } = {}) {
    const rail = document.createElement('div');
    rail.className = 'message-action-rail';

    let avatar;
    const canEdit = typeof onEdit === 'function' && role === 'user';
    if (canEdit) {
        avatar = document.createElement('button');
        avatar.type = 'button';
        avatar.className = `message-avatar message-avatar-${role} message-avatar-btn`;
        avatar.title = t('editMessage');
        avatar.setAttribute('aria-label', t('editMessage'));
        avatar.innerHTML = `
            <svg viewBox="0 0 24 24" width="29" height="29" fill="none"
                stroke="currentColor" stroke-width="2" stroke-linecap="round"
                stroke-linejoin="round">
                <path d="M20 21a8 8 0 0 0-16 0"></path>
                <circle cx="12" cy="7" r="4"></circle>
            </svg>
            <span class="avatar-edit-overlay" aria-hidden="true">${TemplateIcons.EDIT}</span>
        `;
        avatar.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            // Trigger the edit button if present, otherwise call onEdit directly
            const editBtn = rail.querySelector('.edit-btn');
            if (editBtn) editBtn.click();
        });
    } else {
        avatar = document.createElement('div');
        avatar.className = `message-avatar message-avatar-${role === 'ai' ? 'ai' : 'user'}`;
        avatar.setAttribute('aria-hidden', 'true');
        if (role === 'ai') {
            const image = document.createElement('img');
            image.src = ASSISTANT_AVATAR_SRC;
            image.alt = '';
            image.width = 29;
            image.height = 29;
            avatar.appendChild(image);
        } else {
            avatar.innerHTML = `
                <svg viewBox="0 0 24 24" width="29" height="29" fill="none"
                    stroke="currentColor" stroke-width="2" stroke-linecap="round"
                    stroke-linejoin="round">
                    <path d="M20 21a8 8 0 0 0-16 0"></path>
                    <circle cx="12" cy="7" r="4"></circle>
                </svg>
            `;
        }
    }

    const actions = document.createElement('div');
    actions.className = 'message-actions';

    rail.appendChild(avatar);
    rail.appendChild(actions);
    return rail;
}
