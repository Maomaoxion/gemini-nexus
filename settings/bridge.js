import {
    DEFAULT_CONTEXT_MODE,
    DEFAULT_CONTEXT_RECENT_TURNS,
    DEFAULT_SIDE_PANEL_SCOPE,
    normalizeShortcutDefaults,
} from '../shared/config/constants.js';
import { normalizeContextWindowTokens } from '../shared/models/context_window.js';
import { createConnectionSettingsPayload } from '../shared/settings/connection.js';
import { CUSTOM_SELECTION_TOOLS_STORAGE_KEY } from '../shared/settings/selection_tools.js';
import { createSettingsStorageUpdate } from '../shared/settings/save_normalize.js';
import {
    HISTORY_STORAGE_KEYS,
    SETTINGS_STORAGE_KEYS,
    buildDataExportFilename,
    buildHistoryExportPayload,
    buildSettingsExportPayload,
} from '../shared/data_management/index.js';
import { saveSettingsForm } from '../sidepanel/core/bridge_storage.js';
import { downloadText } from '../sidepanel/core/downloads.js';
import {
    getLocalStorageData,
    writeHistoryImport,
    writeLocalStorageData,
    writeSettingsImport,
} from '../sidepanel/core/data_import.js';
import { formatT } from '../sandbox/core/i18n.js';
import { buildSessionStorageReport } from '../sandbox/core/session_storage_report.js';

const SESSION_STORAGE_KEYS = ['geminiSessions', 'geminiDeletedSessionIds'];

function setLocalStorageData(storageUpdate) {
    try {
        const writeResult = chrome.storage.local.set(storageUpdate);
        writeResult?.catch?.((error) => {
            console.warn('Unable to save standalone settings:', error);
        });
    } catch (error) {
        console.warn('Unable to save standalone settings:', error);
    }
}

function hasOwn(object, key) {
    return Boolean(object) && typeof object === 'object' && Object.hasOwn(object, key);
}

function createContextSettingsUpdate(payload) {
    const update = {};
    if (hasOwn(payload, 'windowAuto') || hasOwn(payload, 'windowTokens')) {
        update.geminiContextWindowAuto = payload.windowAuto !== false;
        update.geminiContextWindowTokens = normalizeContextWindowTokens(payload.windowTokens, 0);
    }
    if (hasOwn(payload, 'mode') || hasOwn(payload, 'recentTurns')) {
        Object.assign(update, createSettingsStorageUpdate('SAVE_CONTEXT_SETTINGS', payload));
    }
    return update;
}

export class StandaloneSettingsBridge {
    constructor(controller) {
        this.controller = controller;
        this.handleWindowMessage = this.handleWindowMessage.bind(this);
    }

    init() {
        window.addEventListener('message', this.handleWindowMessage);
        this.controller.setSessionStorageHooks?.({
            getSessionStorageReport: () => this.readSessionStorageReport(),
            deleteSessions: (sessionIds) => this.deleteSessions(sessionIds),
        });
        this.controller.setContextWindowHooks?.({
            getContextWindow: (payload) => this.requestContextWindow(payload),
        });
    }

    async requestContextWindow(payload = {}) {
        try {
            const response = await chrome.runtime.sendMessage({
                action: 'GET_CONTEXT_WINDOW',
                ...payload,
            });
            this.controller.updateContextWindowResult(response);
        } catch (error) {
            this.controller.updateContextWindowResult({
                ok: false,
                error: error?.message || String(error),
            });
        }
    }

    /**
     * The standalone page reads the saved chats straight from extension storage.
     */
    async readSessionStorageReport() {
        try {
            const { geminiSessions } = await getLocalStorageData(['geminiSessions']);
            return buildSessionStorageReport(geminiSessions);
        } catch (error) {
            console.warn('Unable to read saved chats:', error);
            return null;
        }
    }

    async deleteSessions(sessionIds) {
        const ids = (Array.isArray(sessionIds) ? sessionIds : []).filter(Boolean);
        if (ids.length === 0) return { deletedCount: 0, skippedGenerating: false };

        const storedHistory = await getLocalStorageData(SESSION_STORAGE_KEYS);
        const sessions = Array.isArray(storedHistory.geminiSessions)
            ? storedHistory.geminiSessions
            : [];
        const deletedIds = new Set(ids);
        const remaining = sessions.filter((session) => !session?.id || !deletedIds.has(session.id));

        const storedDeletedSessionIds = storedHistory.geminiDeletedSessionIds;
        const deletedSessionIds =
            storedDeletedSessionIds &&
            typeof storedDeletedSessionIds === 'object' &&
            !Array.isArray(storedDeletedSessionIds)
                ? { ...storedDeletedSessionIds }
                : {};
        for (const sessionId of deletedIds) {
            deletedSessionIds[sessionId] = Date.now();
        }

        await writeLocalStorageData({
            geminiSessions: remaining,
            geminiDeletedSessionIds: deletedSessionIds,
        });

        return { deletedCount: sessions.length - remaining.length, skippedGenerating: false };
    }

    async restoreInitialState() {
        let localStorageData;
        try {
            localStorageData = await getLocalStorageData(SETTINGS_STORAGE_KEYS);
        } catch (error) {
            console.warn('Unable to restore settings from extension storage:', error);
            localStorageData = {};
        }
        const shortcuts = normalizeShortcutDefaults(localStorageData.geminiShortcuts);

        this.controller.updateShortcuts(shortcuts);
        this.controller.updateTheme(
            localStorageData.geminiTheme || localStorage.getItem('geminiTheme') || 'system'
        );
        this.controller.updateLanguage(
            localStorageData.geminiLanguage || localStorage.getItem('geminiLanguage') || 'system'
        );
        this.controller.updateTextSelection(localStorageData.geminiTextSelectionEnabled !== false);
        this.controller.updateTextSelectionBlacklist(
            localStorageData.geminiTextSelectionBlacklist || ''
        );
        this.controller.updateCustomSelectionTools(
            localStorageData[CUSTOM_SELECTION_TOOLS_STORAGE_KEY] || []
        );
        this.controller.updateImageTools(localStorageData.geminiImageToolsEnabled !== false);
        this.controller.updateImageToolsBlacklist(localStorageData.geminiImageToolsBlacklist || '');
        this.controller.updateGeneratedImageWatermarkRemoval(
            localStorageData.geminiGeneratedImageWatermarkRemovalEnabled !== false
        );
        this.controller.updateSidebarBehavior(localStorageData.geminiSidebarBehavior || 'auto');
        this.controller.updateSidePanelScope(
            localStorageData.geminiSidePanelScope || DEFAULT_SIDE_PANEL_SCOPE
        );
        this.controller.updateAccountIndices(localStorageData.geminiAccountIndices || '0');
        this.controller.updateContextSettings({
            mode: localStorageData.geminiContextMode || DEFAULT_CONTEXT_MODE,
            recentTurns: localStorageData.geminiContextRecentTurns || DEFAULT_CONTEXT_RECENT_TURNS,
            windowAuto: localStorageData.geminiContextWindowAuto !== false,
            windowTokens: Number.parseInt(localStorageData.geminiContextWindowTokens, 10) || 0,
        });
        this.controller.updateConnectionSettings(
            createConnectionSettingsPayload(localStorageData, { includeLegacyFallbacks: true })
        );

        if (chrome.runtime?.getManifest) {
            this.controller.updateAppVersion(`v${chrome.runtime.getManifest().version}`);
        }
        this.controller.refreshGithubMetadata();
    }

    handleWindowMessage(event) {
        // Only accept messages from our own window (e.g., from the import script).
        // For same-window postMessage, origin may be the window origin or "null",
        // so we rely on event.source identity.
        if (event.source !== window) return;
        if (event.origin && event.origin !== window.location.origin && event.origin !== 'null') {
            // If origin is present and doesn't match, reject. This is belt-and-suspenders:
            // same-window messages should have matching origin or opaque origin.
            return;
        }

        const { action, payload } = event.data || {};
        if (action === 'SAVE_SETTINGS_FORM') return saveSettingsForm(payload);
        if (action === 'SAVE_CONTEXT_SETTINGS') {
            const update = createContextSettingsUpdate(payload);
            if (Object.keys(update).length > 0) setLocalStorageData(update);
            return;
        }
        const update = createSettingsStorageUpdate(action, payload);
        if (update) {
            if (action === 'SAVE_THEME') localStorage.setItem('geminiTheme', update.geminiTheme);
            if (action === 'SAVE_LANGUAGE')
                localStorage.setItem('geminiLanguage', update.geminiLanguage);
            setLocalStorageData(update);
            return;
        }
        switch (action) {
            case 'FORWARD_TO_BACKGROUND':
                this.forwardToBackground(payload);
                return;
            case 'OPEN_EXTERNAL_URL':
                this.openExternalUrl(payload);
                return;
            case 'DOWNLOAD_LOGS':
                // The settings controller posts downloaded logs back through the
                // window message channel; on the standalone page that is this page.
                downloadText(payload?.text || '', payload?.filename || 'gemini-nexus-logs.txt');
                return;
            case 'EXPORT_HISTORY_DATA':
                this.exportHistoryData();
                return;
            case 'IMPORT_HISTORY_DATA':
                this.importHistoryData(payload);
                return;
            case 'EXPORT_SETTINGS_DATA':
                this.exportSettingsData();
                return;
            case 'IMPORT_SETTINGS_DATA':
                this.importSettingsData(payload);
                return;
            default:
                return;
        }
    }

    openExternalUrl(payload) {
        const url = payload?.url;
        if (typeof url === 'string' && /^https?:\/\//i.test(url)) {
            chrome.tabs.create({ url });
        }
    }

    async exportHistoryData() {
        try {
            const storageData = await getLocalStorageData(HISTORY_STORAGE_KEYS);
            const payload = buildHistoryExportPayload(storageData);
            downloadText(
                JSON.stringify(payload, null, 2),
                buildDataExportFilename('history'),
                'application/json'
            );
        } catch (error) {
            console.warn('Unable to export history data:', error);
            if (typeof alert === 'function') {
                alert(
                    formatT('dataExportFailed', { error: error?.message || String(error || '') })
                );
            }
        }
    }

    async exportSettingsData() {
        try {
            const storageData = await getLocalStorageData(SETTINGS_STORAGE_KEYS);
            const payload = buildSettingsExportPayload(storageData);
            downloadText(
                JSON.stringify(payload, null, 2),
                buildDataExportFilename('settings'),
                'application/json'
            );
        } catch (error) {
            console.warn('Unable to export settings data:', error);
            if (typeof alert === 'function') {
                alert(
                    formatT('dataExportFailed', { error: error?.message || String(error || '') })
                );
            }
        }
    }

    async importHistoryData(payload) {
        try {
            await writeHistoryImport(payload);
            window.postMessage(
                {
                    action: 'DATA_IMPORT_RESULT',
                    payload: { kind: 'history', ok: true },
                },
                '*'
            );
        } catch (error) {
            this.postImportError('history', error);
        }
    }

    async importSettingsData(payload) {
        try {
            await writeSettingsImport(payload);
            await this.restoreInitialState();
            window.postMessage(
                {
                    action: 'DATA_IMPORT_RESULT',
                    payload: { kind: 'settings', ok: true },
                },
                '*'
            );
        } catch (error) {
            this.postImportError('settings', error);
        }
    }

    postImportError(kind, error) {
        window.postMessage(
            {
                action: 'DATA_IMPORT_RESULT',
                payload: {
                    kind,
                    ok: false,
                    error: error?.message || null,
                },
            },
            '*'
        );
    }

    async forwardToBackground(payload) {
        if (!payload || !chrome.runtime?.sendMessage) return;

        try {
            const response = await chrome.runtime.sendMessage(payload);
            this.handleBackgroundResponse(response);
        } catch (error) {
            console.warn('Error forwarding settings request:', error);
        }
    }

    handleBackgroundResponse(response) {
        if (!response || typeof response !== 'object') return;

        if (response.action === 'MCP_TEST_RESULT') {
            this.controller.updateMcpTestResult(response);
        } else if (response.action === 'MCP_TOOLS_RESULT') {
            this.controller.updateMcpToolsResult(response);
        } else if (response.action === 'PROVIDER_MODELS_RESULT') {
            this.controller.updateProviderModelsResult(response);
        } else if (response.logs) {
            this.controller.saveLogFile(response.logs);
        }
    }
}
