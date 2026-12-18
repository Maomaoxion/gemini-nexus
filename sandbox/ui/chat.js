import { t } from '../core/i18n.js';
import { copyWithFeedback } from '../render/copy_button.js';
import { cleanupLiveArtifacts } from '../render/artifacts.js';
import { createTurnMessage } from '../render/turn_message.js';
import { TemplateIcons } from './templates/icons.js';

const HISTORY_LAYOUT_DELAY_MS = 50;

function handleHistoryClick(event) {
    const href = event.target.closest('a[href]')?.getAttribute('href');
    if (href && /^https?:\/\//i.test(href)) {
        event.preventDefault();
        event.stopPropagation();
        window.parent.postMessage({ action: 'OPEN_EXTERNAL_URL', payload: { url: href } }, '*');
        return;
    }

    const copyButton = event.target.closest('.copy-code-btn');
    if (!copyButton) return;
    const block = copyButton.closest('.code-block-wrapper');
    copyWithFeedback(copyButton, () => block?.querySelector('code')?.textContent);
}

function observeChangedRows(observer, changes) {
    for (const { addedNodes, removedNodes } of changes) {
        for (const row of removedNodes) {
            if (row.nodeType === Node.ELEMENT_NODE) observer.unobserve(row);
        }
        for (const row of addedNodes) {
            if (row.nodeType === Node.ELEMENT_NODE) observer.observe(row);
        }
    }
}

export class ChatController {
    constructor(elements) {
        this.historyDiv = elements.historyDiv;
        this.statusDiv = elements.statusDiv;
        this.inputFn = elements.inputFn;
        this.sendBtn = elements.sendBtn;
        this.pageContextBtn = document.getElementById('page-context-btn');
        this.liveArtifactsBtn = document.getElementById('live-artifacts-btn');
        this.imagePreview = elements.imagePreview || document.getElementById('image-preview');
        this.footerEl = document.querySelector('.footer');
        this.currentTurnView = null;
        this.shouldFollowBottom = true;
        this.lastScrollTop = 0;
        this.scrollFrame = null;
        this.scrollTimer = null;
        this.userScrollIntent = null;
        this.lastTouchScrollTop = null;
        this.resizeObserver = null;
        this.footerResizeObserver = null;
        this.footerOffsetFrame = null;
        this.lastFooterHeight = 0;
        this.hasAttachments = false;

        this.initListeners();
        this.initEmptyTips();
        this.initFooterOffsetSync();
        this.syncSendEnabled();
    }

    initEmptyTips() {
        const emptyEl = document.getElementById('chat-empty');
        if (!emptyEl) return;
        emptyEl.addEventListener('click', (event) => {
            const trigger = event.target.closest('[data-empty-action]');
            if (!trigger) return;
            const action = trigger.getAttribute('data-empty-action');
            if (action === 'mention-tab') {
                const input = this.inputFn;
                if (!input) return;
                // The @ mention only triggers at a word boundary, so keep the
                // trigger separated from text the user already typed.
                const prefix = input.value && !/\s$/.test(input.value) ? ' ' : '';
                input.value += `${prefix}@`;
                input.setSelectionRange?.(input.value.length, input.value.length);
                input.dispatchEvent(new Event('input', { bubbles: true }));
                input.focus();
            } else if (action === 'capture') {
                // The document's outside-click listener would close the menu again.
                event.stopPropagation();
                document.getElementById('capture-menu-btn')?.click();
            } else if (action === 'upload') {
                document.getElementById('image-input')?.click();
            } else if (action === 'page-context' || action === 'browser-control') {
                const button = document.getElementById(`${action}-btn`);
                if (button?.getAttribute('aria-pressed') === 'true') this.inputFn?.focus();
                else button?.click();
            }
        });
    }

    initListeners() {
        if (this.inputFn) {
            this.inputFn.addEventListener('input', () => {
                this.inputFn.style.height = 'auto';
                this.inputFn.style.height = this.inputFn.scrollHeight + 'px';
                this.updateFooterOffset();
                this.syncSendEnabled();
            });
        }

        if (!this.historyDiv) return;
        this.historyDiv.addEventListener('click', handleHistoryClick);
        this.historyDiv.addEventListener('scroll', () => this.handleHistoryScroll(), {
            passive: true,
        });
        this.historyDiv.addEventListener('wheel', (event) => this.handleHistoryWheel(event), {
            passive: true,
        });
        this.historyDiv.addEventListener('pointerdown', () => this.handleHistoryPointerDown(), {
            passive: true,
        });
        window.addEventListener('pointerup', () => this.handleHistoryPointerUp(), {
            passive: true,
        });
        this.historyDiv.addEventListener('touchstart', () => this.handleHistoryTouchStart(), {
            passive: true,
        });
        this.historyDiv.addEventListener('touchmove', () => this.handleHistoryTouchMove(), {
            passive: true,
        });
        this.initScrollObservers();
    }

    initFooterOffsetSync() {
        this.updateFooterOffset();

        if (!this.footerEl || typeof ResizeObserver === 'undefined') return;

        // Defer the read/write to the next frame: measuring inside the observer
        // callback and immediately writing --footer-height can make Chrome emit
        // "ResizeObserver loop completed with undelivered notifications".
        this.footerResizeObserver = new ResizeObserver(() => {
            if (this.footerOffsetFrame !== null) return;
            this.footerOffsetFrame = window.requestAnimationFrame(() => {
                this.footerOffsetFrame = null;
                this.updateFooterOffset();
            });
        });
        this.footerResizeObserver.observe(this.footerEl);
    }

    updateFooterOffset() {
        if (!this.footerEl) return;

        const rect = this.footerEl.getBoundingClientRect();
        const height = Math.ceil(rect.height || 0);
        if (height <= 0 || height === this.lastFooterHeight) return;

        this.lastFooterHeight = height;
        document.documentElement.style.setProperty('--footer-height', `${height}px`);
    }

    updateStatus(text) {
        if (this.statusDiv) {
            this.statusDiv.innerText = text;
        }
    }

    clear() {
        if (!this.historyDiv) return;
        clearTimeout(this.scrollTimer);
        if (this.scrollFrame !== null) window.cancelAnimationFrame(this.scrollFrame);
        this.scrollFrame = null;
        this.shouldFollowBottom = true;
        this.lastScrollTop = 0;
        // A switch can leave an open editor or thinking timer behind. Clean all
        // preview listeners in one pass, including previews outside message rows.
        for (const row of this.historyDiv.children) {
            row.__messageController?.dispose?.({ cleanupArtifacts: false });
        }
        cleanupLiveArtifacts(this.historyDiv);
        this.historyDiv.replaceChildren();
        this.userScrollIntent = null;
        this.lastTouchScrollTop = null;
        this.currentTurnView = null;
    }

    beginTurn(options = {}) {
        if (!this.historyDiv) return null;

        // A user message with no reply yet leaves an empty turn behind; drop it
        // before starting the next one.
        if (
            this.currentTurnView?.el &&
            !this.currentTurnView.contentEl?.childElementCount &&
            this.historyDiv.contains(this.currentTurnView.el)
        ) {
            this.currentTurnView.el.remove();
        }

        this.currentTurnView = createTurnMessage(this.historyDiv, options);
        return this.currentTurnView;
    }

    getTurnView() {
        return this.currentTurnView;
    }

    getTurnContainer() {
        if (!this.historyDiv) return null;
        if (
            this.currentTurnView &&
            this.currentTurnView.el &&
            this.historyDiv.contains(this.currentTurnView.el)
        ) {
            return this.currentTurnView.el;
        }
        const view = this.beginTurn();
        return view ? view.el : null;
    }

    setTurnView(view) {
        this.currentTurnView = view || null;
    }

    isNearBottom(threshold = 120) {
        if (!this.historyDiv) return null;

        const distanceFromBottom =
            this.historyDiv.scrollHeight - this.historyDiv.scrollTop - this.historyDiv.clientHeight;

        return distanceFromBottom <= threshold;
    }

    getScrollState() {
        if (!this.historyDiv) return null;

        return {
            scrollTop: this.historyDiv.scrollTop,
            scrollHeight: this.historyDiv.scrollHeight,
            clientHeight: this.historyDiv.clientHeight,
            isNearBottom: this.isNearBottom(),
        };
    }

    // Wheel-up is an explicit "I want to read earlier content" signal.
    handleHistoryWheel(event) {
        const deltaY = Number(event?.deltaY) || 0;
        if (deltaY === 0) return;

        this.userScrollIntent = deltaY < 0 ? 'up' : 'down';
        if (deltaY < 0) {
            this.shouldFollowBottom = false;
            this.cancelScheduledBottomScroll();
        }
    }

    handleHistoryPointerDown() {
        this.userScrollIntent = 'pointer';
    }

    handleHistoryPointerUp() {
        if (this.userScrollIntent === 'pointer') this.userScrollIntent = null;
    }

    handleHistoryTouchStart() {
        this.userScrollIntent = 'pointer';
        this.lastTouchScrollTop = this.historyDiv?.scrollTop ?? null;
    }

    handleHistoryTouchMove() {
        if (!this.historyDiv || this.lastTouchScrollTop === null) return;

        const scrollTop = this.historyDiv.scrollTop;
        if (scrollTop < this.lastTouchScrollTop - 2) {
            this.shouldFollowBottom = false;
            this.cancelScheduledBottomScroll();
        }
        this.lastTouchScrollTop = scrollTop;
    }

    handleHistoryScroll() {
        const isNearBottom = this.isNearBottom();
        if (isNearBottom === null) return;

        this.lastScrollTop = this.historyDiv.scrollTop;
        if (!isNearBottom) {
            this.shouldFollowBottom = false;
            this.cancelScheduledBottomScroll();
            if (this.userScrollIntent !== 'pointer') this.userScrollIntent = null;
            return;
        }

        // Programmatic auto-scroll must not re-arm following after the user
        // scrolled away; only an intentional downward scroll does that.
        if (this.userScrollIntent === 'down' || this.userScrollIntent === 'pointer') {
            this.shouldFollowBottom = true;
        }
        if (this.userScrollIntent !== 'pointer') this.userScrollIntent = null;
    }

    initScrollObservers() {
        if (!this.historyDiv) return;

        if (typeof ResizeObserver !== 'undefined') {
            this.resizeObserver = new ResizeObserver(() => this.followStreamingContent());
            this.resizeObserver.observe(this.historyDiv);
            for (const row of this.historyDiv.children) this.resizeObserver.observe(row);
        }

        if (typeof MutationObserver === 'undefined') return;
        // Row resizes cover streamed text and image loads. Only watch the
        // entire subtree when the browser lacks ResizeObserver.
        const watchSubtree = !this.resizeObserver;
        const observer = new MutationObserver((changes) => {
            if (this.resizeObserver) observeChangedRows(this.resizeObserver, changes);
            if (this.historyDiv.childElementCount) this.followStreamingContent();
        });
        observer.observe(this.historyDiv, {
            childList: true,
            subtree: watchSubtree,
            characterData: watchSubtree,
        });
    }

    cancelScheduledBottomScroll() {
        if (this.scrollFrame === null) return;
        window.cancelAnimationFrame(this.scrollFrame);
        this.scrollFrame = null;
    }

    scheduleBottomScroll(behavior = 'instant') {
        if (!this.historyDiv) return;
        if (this.scrollFrame !== null) return;

        this.scrollFrame = window.requestAnimationFrame(() => {
            this.scrollFrame = null;
            if (!this.historyDiv || !this.shouldFollowBottom) return;
            // Chrome may deliver the scroll event after this frame. A growing
            // reply changes scrollHeight, but moving up also lowers scrollTop.
            if (this.historyDiv.scrollTop < this.lastScrollTop && !this.isNearBottom()) {
                this.shouldFollowBottom = false;
                return;
            }
            this.historyDiv.scrollTo({
                top: this.historyDiv.scrollHeight,
                behavior,
            });
        });
    }

    followBottom({ smooth = false } = {}) {
        this.shouldFollowBottom = true;
        this.scheduleBottomScroll(smooth ? 'smooth' : 'instant');
    }

    followStreamingContent() {
        if (!this.shouldFollowBottom) return;
        this.scheduleBottomScroll('instant');
    }

    // History restoration and explicit navigation share a single pending scroll.
    // A later request supersedes it, and clear() cancels it on session changes.
    #scheduleHistoryScroll(scroll) {
        clearTimeout(this.scrollTimer);
        this.scrollTimer = setTimeout(scroll, HISTORY_LAYOUT_DELAY_MS);
    }

    restoreScrollState(state) {
        if (!this.historyDiv || !state) return;
        this.shouldFollowBottom = state.isNearBottom;
        this.#scheduleHistoryScroll(() => {
            this.shouldFollowBottom = Boolean(state.isNearBottom);
            if (this.shouldFollowBottom) {
                this.scheduleBottomScroll('instant');
                return;
            }
            const maxScrollTop = Math.max(
                0,
                this.historyDiv.scrollHeight - this.historyDiv.clientHeight
            );
            this.historyDiv.scrollTop = Math.min(state.scrollTop, maxScrollTop);
        });
    }

    scrollToBottom(options = {}) {
        if (!this.historyDiv) return;
        if (options.mode !== 'bottom' && options.force !== true && !this.shouldFollowBottom) return;
        this.#scheduleHistoryScroll(() => {
            if (!this.historyDiv) return;
            if (options.mode === 'bottom') {
                this.shouldFollowBottom = true;
                this.scheduleBottomScroll('instant');
                return;
            }
            if (options.force !== true && !this.shouldFollowBottom) return;

            // Scroll to the start of the last message to ensure visibility from the beginning.
            // offsetTop is relative to the nearest positioned ancestor (the turn
            // bubble), not the scroll container, so measure with rects instead.
            const lastChild = this.historyDiv.lastElementChild;
            const lastMsg =
                lastChild?.classList?.contains('turn-message') === true
                    ? lastChild.querySelector('.turn-content > *:last-child') || lastChild
                    : lastChild;
            if (lastMsg) {
                const containerRect = this.historyDiv.getBoundingClientRect();
                const targetRect = lastMsg.getBoundingClientRect();
                const targetTop =
                    this.historyDiv.scrollTop + targetRect.top - containerRect.top - 20;
                this.historyDiv.scrollTo({
                    top: Math.max(0, targetTop),
                    behavior: 'smooth',
                });
            } else {
                this.historyDiv.scrollTop = this.historyDiv.scrollHeight;
            }
        });
    }

    getInputValue() {
        return this.inputFn?.value || '';
    }

    setInputValue(value, options = {}) {
        if (!this.inputFn) return;
        this.inputFn.value = typeof value === 'string' ? value : '';
        this.inputFn.style.height = 'auto';
        if (this.inputFn.value) {
            this.inputFn.style.height = `${this.inputFn.scrollHeight}px`;
        }
        this.updateFooterOffset();
        if (options.focus) this.inputFn.focus();
        this.syncSendEnabled();
    }

    resetInput() {
        if (this.inputFn) {
            this.inputFn.value = '';
            this.inputFn.style.height = 'auto';
            this.updateFooterOffset();
            // Chrome blocks focus in a sandbox until the user interacts with it.
            if (window.parent === window || navigator.userActivation?.hasBeenActive !== false) {
                this.inputFn.focus();
            }
        }
        this.syncSendEnabled();
    }

    setHasAttachments(hasAttachments) {
        this.hasAttachments = hasAttachments === true;
        this.syncSendEnabled();
    }

    hasSendableContent() {
        const text = this.inputFn?.value?.trim() || '';
        if (text) return true;
        if (this.hasAttachments) return true;
        if (this.imagePreview?.classList.contains('has-image')) return true;
        return false;
    }

    syncSendEnabled() {
        if (!this.sendBtn) return;
        // Stop must always be clickable while generating.
        if (this.sendBtn.classList.contains('generating')) {
            this.sendBtn.disabled = false;
            this.sendBtn.setAttribute('aria-disabled', 'false');
            return;
        }
        // Keep the button enabled so click always fires and can show "enter a
        // message" feedback. Visual/aria still reflect empty vs ready state.
        const canSend = this.hasSendableContent();
        this.sendBtn.disabled = false;
        this.sendBtn.setAttribute('aria-disabled', canSend ? 'false' : 'true');
        this.sendBtn.classList.toggle('is-empty', !canSend);
    }

    togglePageContext(isActive) {
        if (this.pageContextBtn) {
            this.pageContextBtn.classList.toggle('active', isActive);
            this.pageContextBtn.setAttribute('aria-pressed', isActive ? 'true' : 'false');
        }
    }

    toggleLiveArtifacts(isActive) {
        if (this.liveArtifactsBtn) {
            this.liveArtifactsBtn.classList.toggle('active', isActive);
            this.liveArtifactsBtn.setAttribute('aria-pressed', isActive ? 'true' : 'false');
        }
    }

    setLoading(isLoading) {
        this.updateStatus('');
        this.statusDiv?.classList.toggle('thinking', isLoading);
        if (!this.sendBtn) return;

        const titleKey = isLoading ? 'stopGenerating' : 'sendMessageTooltip';
        this.sendBtn.innerHTML = isLoading ? TemplateIcons.STOP : TemplateIcons.SEND;
        this.sendBtn.dataset.i18nTitle = titleKey;
        this.sendBtn.title = isLoading ? t('stopGenerating') : t('sendMessageTooltip');
        this.sendBtn.setAttribute('aria-label', this.sendBtn.title);
        this.sendBtn.classList.toggle('generating', isLoading);
        this.syncSendEnabled();
    }
}
