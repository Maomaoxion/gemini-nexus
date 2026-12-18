import { normalizeContextWindowTokens } from '../../shared/models/context_window.js';
import { createConnectionStorageUpdate } from '../../shared/settings/connection.js';
import { createSettingsStorageUpdate } from '../../shared/settings/save_normalize.js';
import { getRuntimeLastError } from '../../shared/logging/runtime_error.js';
import { getDedicatedApiStorageKeys } from '../../shared/settings/dedicated_providers.js';
import {
    mergeGroupSaveWithCurrent,
    mergeSessionSaveWithCurrent,
    normalizeDeletedSessionIds,
    normalizeSessionSavePayload,
} from './session_merge.js';
import { captureDisplayStill } from './screen_capture.js';
import { handleWindowMessageAction } from './window_actions.js';
import {
    forwardToBackground as forwardPayloadToBackground,
    isMessageForCurrentTab,
} from './background_forwarding.js';
import {
    getLocalStorageData,
    importHistoryData as importHistoryDataPayload,
    importSettingsData as importSettingsDataPayload,
} from './data_import.js';
import {
    restoreConnectionSettings,
    restoreSidebarExpanded,
    restoreSidePanelInputDrafts,
    saveSidePanelInputDraft,
    saveSidePanelSessionBinding,
    saveThinkingLevel as saveThinkingLevelStorage,
} from './bridge_storage.js';
import { withHistoryWriteLock } from '../../shared/data_management/history_lock.js';

function getModelSaveKey(payload) {
    if (payload && typeof payload === 'object') {
        const dedicatedKeys = getDedicatedApiStorageKeys(payload.provider);
        if (dedicatedKeys) return dedicatedKeys.selectedModel;
        if (payload.provider === 'web') return 'geminiWebSelectedModel';
        if (payload.provider === 'official') return 'geminiOfficialSelectedModel';
        return payload.provider === 'openai' ? 'geminiOpenaiSelectedModel' : 'geminiModel';
    }

    return 'geminiModel';
}

function getModelSaveValue(payload) {
    if (payload && typeof payload === 'object') {
        return payload.model;
    }

    return payload;
}

// With the `unlimitedStorage` permission granted, the 10MB local-storage quota
// no longer applies to sessions, so the >95% guard below must not silently
// skip writes it would otherwise allow. `null` means "not resolved yet" and
// keeps the conservative (pre-permission) behavior.
let unlimitedStorageGranted = null;

export function setUnlimitedStorageGrantForTest(granted) {
    unlimitedStorageGranted = granted === true ? true : granted === false ? false : null;
}

function refreshUnlimitedStorageGrant() {
    try {
        if (typeof chrome?.permissions?.contains !== 'function') return;
        chrome.permissions.contains({ permissions: ['unlimitedStorage'] }, (granted) => {
            if (chrome.runtime?.lastError) return;
            unlimitedStorageGranted = granted === true;
        });
    } catch {
        // Permission API unavailable; keep the conservative default.
    }
}

function hasOwn(object, key) {
    return Boolean(object) && typeof object === 'object' && Object.hasOwn(object, key);
}

export class MessageBridge {
    constructor(frameManager, stateManager) {
        this.frame = frameManager;
        this.state = stateManager;
        this.pendingPageRequests = new Map();
    }

    init() {
        window.addEventListener('message', this.handleWindowMessage.bind(this));
        chrome.runtime.onMessage.addListener(this.handleRuntimeMessage.bind(this));
        refreshUnlimitedStorageGrant();
    }

    handleWindowMessage(event) {
        // Security check: Only accept messages from our direct sandbox iframe.
        if (!this.frame.isWindow(event.source)) return;
        // Additional origin hardening: sandbox iframes have opaque origin ("null"),
        // but a non-null, non-matching origin indicates a spoofed source.
        if (event.origin && event.origin !== 'null') {
            try {
                const extensionOrigin = chrome.runtime.getURL('').replace(/\/$/, '');
                if (event.origin !== extensionOrigin) return;
            } catch {
                // Chrome API unavailable; rely on event.source check alone.
            }
        }

        const { action, payload } = event.data || {};
        if (!action) return;

        handleWindowMessageAction(action, payload, this);
    }

    openFullPage() {
        const url = chrome.runtime.getURL('sidepanel/index.html?standalone=1');
        chrome.tabs.create({ url });
    }

    openSettingsPage() {
        this.isRunningInTab()
            .then((isTab) => {
                if (isTab) {
                    this.frame.postMessage({ action: 'OPEN_SETTINGS_MODAL' });
                    return;
                }

                const url = chrome.runtime.getURL('settings/index.html');
                chrome.tabs.create({ url });
            })
            .catch(() => {
                const url = chrome.runtime.getURL('settings/index.html');
                chrome.tabs.create({ url });
            });
    }

    isRunningInTab() {
        return new Promise((resolve) => {
            if (!chrome.tabs || typeof chrome.tabs.getCurrent !== 'function') {
                this.state.setHostTabId?.(null);
                resolve(false);
                return;
            }

            chrome.tabs.getCurrent((tab) => {
                if (getRuntimeLastError()) {
                    // Same guard as StateManager: a rejected lookup must not be
                    // read as "not running in a tab".
                    this.state.setHostTabId?.(null);
                    resolve(false);
                    return;
                }
                const tabId = Number.isInteger(tab?.id) && tab.id > 0 ? tab.id : null;
                this.state.setHostTabId?.(tabId);
                resolve(Boolean(tabId));
            });
        });
    }

    openExternalUrl(payload) {
        const url = payload?.url;
        if (typeof url === 'string' && /^https?:\/\//i.test(url)) {
            chrome.tabs.create({ url });
        }
    }

    requestScreenCapture(requestId) {
        captureDisplayStill()
            .then((payload) => {
                this.postBackgroundMessage({ ...payload, requestId });
            })
            .catch((error) => {
                this.postBackgroundMessage({
                    action: 'SCREEN_CAPTURE_ERROR',
                    requestId,
                    error: error?.message || 'Screen capture failed',
                });
            });
    }

    forwardToBackground(payload) {
        if (
            payload?.requestId &&
            ['INITIATE_CAPTURE', 'GET_ACTIVE_SELECTION'].includes(payload.action)
        ) {
            // Discard abandoned requests from tabs closed during selection.
            const pending = this.pendingPageRequests;
            if (pending.size >= 64) pending.delete(pending.keys().next().value);
            pending.set(payload.requestId, payload.action);
        }
        forwardPayloadToBackground(this, payload);
    }

    restoreConnectionSettings() {
        restoreConnectionSettings(this.frame);
    }

    restoreSidebarExpanded() {
        restoreSidebarExpanded(this.frame);
    }

    restoreSidePanelInputDrafts() {
        restoreSidePanelInputDrafts(this.frame);
    }

    saveSidePanelInputDraft(payload) {
        saveSidePanelInputDraft(payload);
    }

    saveSidebarExpanded(payload) {
        this.state.save('geminiSidebarExpanded', payload !== false);
    }

    saveSelectedModel(payload) {
        const model = getModelSaveValue(payload);
        if (typeof model === 'string' && model.trim()) {
            this.state.save(getModelSaveKey(payload), model);
        }
    }

    saveThinkingLevel(payload) {
        saveThinkingLevelStorage(this.state, payload);
    }

    saveSidePanelSessionBinding(payload) {
        return saveSidePanelSessionBinding(payload);
    }

    saveContextSettings(payload) {
        const storageUpdate = {};
        if (hasOwn(payload, 'windowAuto') || hasOwn(payload, 'windowTokens')) {
            storageUpdate.geminiContextWindowAuto = payload?.windowAuto !== false;
            storageUpdate.geminiContextWindowTokens = normalizeContextWindowTokens(
                payload?.windowTokens,
                0
            );
        }
        if (hasOwn(payload, 'mode') || hasOwn(payload, 'recentTurns')) {
            Object.assign(
                storageUpdate,
                createSettingsStorageUpdate('SAVE_CONTEXT_SETTINGS', payload)
            );
        }
        if (Object.keys(storageUpdate).length === 0) return;
        if (typeof this.state.saveMany === 'function') {
            this.state.saveMany(storageUpdate);
            return;
        }

        for (const [key, value] of Object.entries(storageUpdate)) {
            this.state.save(key, value);
        }
    }

    saveConnectionSettings(payload) {
        const storageUpdate = createConnectionStorageUpdate(payload);
        if (typeof this.state.saveMany === 'function') {
            this.state.saveMany(storageUpdate);
            return;
        }

        for (const [key, value] of Object.entries(storageUpdate)) {
            this.state.save(key, value);
        }
    }

    importHistoryData(payload) {
        importHistoryDataPayload(this.frame, payload);
    }

    importSettingsData(payload) {
        importSettingsDataPayload(this.frame, payload);
    }

    postBackgroundMessage(payload) {
        this.frame.postMessage({
            action: 'BACKGROUND_MESSAGE',
            payload,
        });
    }

    saveSessionsSafely(payload) {
        const { sessions, mutation } = normalizeSessionSavePayload(payload);
        if (!Array.isArray(sessions)) return;

        // Take the lock before checking quota so a fast background reply cannot
        // overtake creation of the chat it belongs to.
        return this.saveHistory(() => this._performSessionWrite(sessions, mutation));
    }

    saveGroupSafely(mutation) {
        if (!mutation?.type) return;
        return this.saveHistory(async () => {
            const keys = ['geminiGroups'];
            if (mutation.type === 'deleteGroup') keys.push('geminiSessions');
            const data = await getLocalStorageData(keys);
            const update = mergeGroupSaveWithCurrent(mutation, data);
            if (update) return this.state.saveMany(update);
            this.frame.postMessage({ action: 'RESTORE_GROUPS', payload: data.geminiGroups || [] });
        });
    }

    saveHistory(operation) {
        return withHistoryWriteLock(operation).catch((error) => {
            console.warn('Unable to save history:', error);
            this.frame.postMessage({ action: 'HISTORY_SAVE_FAILED' });
        });
    }

    async _hasSessionQuota() {
        if (unlimitedStorageGranted === true) return true;
        const storage = chrome.storage.local;
        const quota = storage.QUOTA_BYTES;
        if (!quota || typeof storage.getBytesInUse !== 'function') return true;

        const bytesUsed = await new Promise((resolve) => storage.getBytesInUse(resolve));
        const ratio = bytesUsed / quota;
        if (ratio > 0.95) {
            console.warn(
                `[Gemini Nexus] Storage nearly full (${bytesUsed}/${quota} bytes); skipping session save to avoid a quota error. Delete old sessions to free space.`
            );
            this.reportStorageQuotaExceeded({ bytesUsed, quota });
            return false;
        }
        if (ratio > 0.8) {
            console.warn(
                `[Gemini Nexus] Storage usage is high (${Math.round(ratio * 100)}%). Consider deleting old sessions.`
            );
        }
        return true;
    }

    /**
     * Tell the sandbox the save was skipped so it can warn the user instead of
     * leaving a conversation that will silently vanish on the next reload.
     * Throttled: one message per minute is enough to inform without spamming.
     */
    reportStorageQuotaExceeded({ bytesUsed, quota }) {
        const now = Date.now();
        if (this._lastQuotaWarningAt && now - this._lastQuotaWarningAt < 60000) return;
        this._lastQuotaWarningAt = now;
        this.frame.postMessage({
            action: 'STORAGE_QUOTA_EXCEEDED',
            payload: {
                usedBytes: bytesUsed,
                quotaBytes: quota,
                usedPercent: Math.round((bytesUsed / quota) * 100),
            },
        });
        this.postBackgroundMessage({
            action: 'HISTORY_SAVE_BLOCKED',
            reason: 'quota',
        });
    }

    async _performSessionWrite(sessions, mutation) {
        const deletedIdList =
            mutation?.type === 'deleteSession' && mutation.sessionId
                ? [mutation.sessionId]
                : mutation?.type === 'deleteSessions' && Array.isArray(mutation.sessionIds)
                  ? mutation.sessionIds.filter(Boolean)
                  : [];
        // Never block the operations that free space.
        const deleting = deletedIdList.length > 0;
        if (!deleting && mutation?.type !== 'pruneSessions' && !(await this._hasSessionQuota()))
            return;
        const targetGroup =
            mutation?.type === 'updateSessionGroups' && mutation.sessionId
                ? sessions.find((session) => session?.id === mutation.sessionId)?.groupId
                : null;
        const keys = ['geminiSessions', 'geminiDeletedSessionIds'];
        if (targetGroup) keys.push('geminiGroups');
        const result = await getLocalStorageData(keys);
        if (targetGroup && !result.geminiGroups?.some((group) => group?.id === targetGroup)) {
            this.frame.postMessage({
                action: 'RESTORE_SESSIONS',
                payload: result.geminiSessions || [],
            });
            return;
        }
        const deletedSessionIds = normalizeDeletedSessionIds(result.geminiDeletedSessionIds);
        for (const deletedId of deletedIdList) {
            deletedSessionIds[deletedId] = Date.now();
        }

        const merged = mergeSessionSaveWithCurrent(
            sessions,
            result.geminiSessions,
            mutation,
            deletedSessionIds
        );
        if (deleting) {
            return this.state.saveMany({
                geminiSessions: merged,
                geminiDeletedSessionIds: deletedSessionIds,
            });
        }

        return this.state.save('geminiSessions', merged);
    }

    handleRuntimeMessage(message) {
        // Both the side panel and a standalone page can be bound to the same tab.
        if (
            ['SELECTION_RESULT', 'CROP_SCREENSHOT', 'SCREEN_CAPTURE_ERROR'].includes(
                message?.action
            )
        ) {
            const expected =
                message.action === 'SELECTION_RESULT' ? 'GET_ACTIVE_SELECTION' : 'INITIATE_CAPTURE';
            if (this.pendingPageRequests.get(message.requestId) !== expected) return;
            this.pendingPageRequests.delete(message.requestId);
        } else if (!isMessageForCurrentTab(this.state, message)) return;

        if (message.action === 'SIDE_PANEL_ACTION_PENDING') {
            this.state.takePendingAction();
            return;
        }

        if (message.action === 'SESSIONS_UPDATED') {
            this.state.updateSessions(message.sessions);
            this.frame.postMessage({
                action: 'RESTORE_SESSIONS',
                payload: message.sessions,
            });
            return;
        }

        this.frame.postMessage({
            action: 'BACKGROUND_MESSAGE',
            payload: message,
        });
    }
}
