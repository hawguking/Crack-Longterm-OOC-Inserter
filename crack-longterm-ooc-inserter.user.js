// ==UserScript==
// @name         크랙 장기기억 OOC 삽입기
// @namespace    https://github.com/hawguking/Crack-Longterm-OOC-Inserter
// @version      1.3.0
// @description  현재 채팅의 장기기억을 검색·선택하여 채팅 입력칸 끝에 OOC 형식으로 삽입합니다.
// @author       Hawguking
// @homepageURL  https://github.com/hawguking/Crack-Longterm-OOC-Inserter
// @supportURL   https://github.com/hawguking/Crack-Longterm-OOC-Inserter/issues
// @updateURL    https://raw.github.com/hawguking/Crack-Longterm-OOC-Inserter/refs/heads/main/crack-longterm-ooc-inserter.user.js
// @downloadURL  https://raw.github.com/hawguking/Crack-Longterm-OOC-Inserter/refs/heads/main/crack-longterm-ooc-inserter.user.js
// @match        https://crack.wrtn.ai/*
// @grant        none
// @run-at       document-idle
// ==/UserScript==

(function () {
    'use strict';

    const SCRIPT_ID = 'crack-longterm-ooc-inserter';
    const BUTTON_ID = `${SCRIPT_ID}-button`;
    const PANEL_ID = `${SCRIPT_ID}-panel`;
    const STYLE_ID = `${SCRIPT_ID}-style`;
    const API_BASE = 'https://crack-api.wrtn.ai/crack-gen/v3/chats';
    const PREFIX_STORAGE_KEY = `${SCRIPT_ID}:ooc-prefix`;
    const SUFFIX_STORAGE_KEY = `${SCRIPT_ID}:ooc-suffix`;
    const PAGE_SIZE_STORAGE_KEY = `${SCRIPT_ID}:page-size`;
    const FLATTEN_MEMORIES_STORAGE_KEY = `${SCRIPT_ID}:flatten-memories`;
    const DEFAULT_OOC_PREFIX = 'OOC 다음은 관련 기억임.';
    const DEFAULT_OOC_SUFFIX = '';
    const DEFAULT_PAGE_SIZE = 30;
    const PAGE_SIZE_OPTIONS = [30, 50, 100];

    const ROUTE_RETRY_DELAYS = [80, 180, 360, 700, 1200, 2000, 3200, 5000, 7600];
    const TRANSIENT_OBSERVER_MS = 9000;

    const state = {
        button: null,
        panel: null,
        summaries: [],
        selectedIds: new Set(),
        expandedIds: new Set(),
        query: '',
        loading: false,
        requestSerial: 0,
        abortController: null,
        lastUrlKey: getUrlKey(),
        injectionTimers: [],
        transientObserver: null,
        transientObserverTimer: 0,
        injectRaf: 0,
        oocPrefix: loadTextSetting(PREFIX_STORAGE_KEY, DEFAULT_OOC_PREFIX, false),
        oocSuffix: loadTextSetting(SUFFIX_STORAGE_KEY, DEFAULT_OOC_SUFFIX, true),
        pageSize: loadPageSize(),
        flattenMemories: loadBooleanSetting(FLATTEN_MEMORIES_STORAGE_KEY, false),
        currentPage: 1,
        settingsOpen: false
    };

    function normalizeSettingText(value) {
        // 사용자가 입력한 앞뒤 공백과 줄바꿈을 그대로 보존합니다.
        return String(value ?? '').replace(/\r\n?/g, '\n');
    }

    function loadTextSetting(key, defaultValue, allowEmpty) {
        try {
            const stored = localStorage.getItem(key);
            if (stored === null) return defaultValue;
            const normalized = normalizeSettingText(stored);
            if (!allowEmpty && !normalized.trim()) return defaultValue;
            return normalized;
        } catch (_) {
            return defaultValue;
        }
    }

    function loadPageSize() {
        try {
            const stored = Number(localStorage.getItem(PAGE_SIZE_STORAGE_KEY));
            return PAGE_SIZE_OPTIONS.includes(stored) ? stored : DEFAULT_PAGE_SIZE;
        } catch (_) {
            return DEFAULT_PAGE_SIZE;
        }
    }

    function loadBooleanSetting(key, defaultValue) {
        try {
            const stored = localStorage.getItem(key);
            if (stored === null) return defaultValue;
            return stored === 'true';
        } catch (_) {
            return defaultValue;
        }
    }

    function saveSettings(prefix, suffix, pageSize, flattenMemories) {
        const normalizedPrefix = normalizeSettingText(prefix);
        const normalizedSuffix = normalizeSettingText(suffix);
        const normalizedPageSize = Number(pageSize);

        if (!normalizedPrefix.trim()) throw new Error('앞 문구를 비워 둘 수 없습니다.');
        if (!PAGE_SIZE_OPTIONS.includes(normalizedPageSize)) throw new Error('목록 표시 개수가 올바르지 않습니다.');

        localStorage.setItem(PREFIX_STORAGE_KEY, normalizedPrefix);
        localStorage.setItem(SUFFIX_STORAGE_KEY, normalizedSuffix);
        localStorage.setItem(PAGE_SIZE_STORAGE_KEY, String(normalizedPageSize));
        localStorage.setItem(FLATTEN_MEMORIES_STORAGE_KEY, String(Boolean(flattenMemories)));

        state.oocPrefix = normalizedPrefix;
        state.oocSuffix = normalizedSuffix;
        state.pageSize = normalizedPageSize;
        state.flattenMemories = Boolean(flattenMemories);
        state.currentPage = 1;
    }

    function resetTextSettings() {
        try {
            localStorage.removeItem(PREFIX_STORAGE_KEY);
            localStorage.removeItem(SUFFIX_STORAGE_KEY);
        } catch (_) {}

        state.oocPrefix = DEFAULT_OOC_PREFIX;
        state.oocSuffix = DEFAULT_OOC_SUFFIX;
    }

    function getUrlKey() {
        return location.pathname + location.search + location.hash;
    }

    function isChatPage() {
        return /\/stories\/[^/]+\/episodes\/[^/]+/.test(location.pathname)
            || /\/characters\/[^/]+\/chats\/[^/]+/.test(location.pathname)
            || /\/u\/[^/]+\/c\/[^/]+/.test(location.pathname)
            || /\/episodes\/[^/]+/.test(location.pathname);
    }

    function getChatId() {
        const patterns = [
            /\/stories\/[^/]+\/episodes\/([^/?#]+)/,
            /\/characters\/[^/]+\/chats\/([^/?#]+)/,
            /\/u\/[^/]+\/c\/([^/?#]+)/,
            /\/episodes\/([^/?#]+)/
        ];

        for (const pattern of patterns) {
            const match = location.pathname.match(pattern);
            if (match) return match[1];
        }
        return null;
    }

    function getCookie(name) {
        const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const match = document.cookie.match(new RegExp(`(?:^|;\\s*)${escaped}=([^;]*)`));
        return match ? decodeURIComponent(match[1]) : null;
    }

    function normalizeApiData(payload) {
        if (!payload || typeof payload !== 'object') return {};
        return payload.data && typeof payload.data === 'object' ? payload.data : payload;
    }

    async function apiGet(url, signal) {
        const token = getCookie('access_token');
        if (!token) throw new Error('access_token 쿠키를 찾을 수 없습니다. 로그인 상태를 확인해 주세요.');

        const wrtnId = getCookie('__w_id');
        const response = await fetch(url, {
            method: 'GET',
            headers: {
                Authorization: `Bearer ${token}`,
                Accept: 'application/json',
                platform: 'web',
                ...(wrtnId ? { 'x-wrtn-id': wrtnId } : {})
            },
            signal
        });

        const rawText = await response.text();
        let payload = {};
        if (rawText) {
            try {
                payload = JSON.parse(rawText);
            } catch (_) {
                throw new Error(`서버 응답을 JSON으로 해석할 수 없습니다. (HTTP ${response.status})`);
            }
        }

        if (!response.ok) {
            const message = payload?.message || payload?.error?.message || rawText || `HTTP ${response.status}`;
            throw new Error(`장기기억 요청 실패: ${message}`);
        }

        return normalizeApiData(payload);
    }

    async function fetchAllLongTermSummaries(signal) {
        const chatId = getChatId();
        if (!chatId) throw new Error('현재 주소에서 채팅방 ID를 찾을 수 없습니다.');

        const all = [];
        const seenCursors = new Set();
        let cursor = null;

        for (let page = 0; page < 100; page += 1) {
            const params = new URLSearchParams({
                limit: '20',
                type: 'longTerm',
                orderBy: 'newest',
                filter: 'all'
            });
            if (cursor) params.set('cursor', cursor);

            const data = await apiGet(`${API_BASE}/${encodeURIComponent(chatId)}/summaries?${params}`, signal);
            const pageItems = Array.isArray(data.summaries)
                ? data.summaries
                : Array.isArray(data.items)
                    ? data.items
                    : [];

            all.push(...pageItems);

            const nextCursor = data.nextCursor
                || data.pagination?.nextCursor
                || data.pageInfo?.nextCursor
                || null;

            if (!nextCursor || pageItems.length === 0 || seenCursors.has(nextCursor)) break;
            seenCursors.add(nextCursor);
            cursor = nextCursor;
        }

        return all.map((item, index) => ({
            id: String(item._id || item.id || `memory-${index}`),
            title: String(item.title || '제목 없음').trim(),
            summary: String(item.summary || item.content || '').trim(),
            raw: item
        }));
    }

    function injectStyles() {
        if (document.getElementById(STYLE_ID)) return;

        const style = document.createElement('style');
        style.id = STYLE_ID;
        style.textContent = `
            #${BUTTON_ID} {
                display: inline-flex;
                align-items: center;
                justify-content: center;
                min-width: 0;
                height: 36px;
                padding: 0 12px;
                border: 1px solid rgba(148, 163, 184, .55);
                border-radius: 7px;
                background: var(--cloi-button-bg, rgba(255, 255, 255, .92));
                color: var(--cloi-button-text, #1f2937);
                font: 600 13px/1 -apple-system, BlinkMacSystemFont, "Segoe UI", "Noto Sans KR", sans-serif;
                white-space: nowrap;
                cursor: pointer;
                box-shadow: 0 1px 2px rgba(0, 0, 0, .08);
                transition: background .15s ease, border-color .15s ease, transform .05s ease;
                user-select: none;
            }
            #${BUTTON_ID}:hover { background: var(--cloi-button-hover, #f1f5f9); }
            #${BUTTON_ID}:active { transform: translateY(1px); }
            #${BUTTON_ID}[aria-expanded="true"] {
                border-color: #64748b;
                background: var(--cloi-button-active, #e2e8f0);
            }

            #${PANEL_ID} {
                --cloi-bg: #ffffff;
                --cloi-sub-bg: #f8fafc;
                --cloi-text: #172033;
                --cloi-muted: #64748b;
                --cloi-border: #d8dee9;
                --cloi-hover: #f1f5f9;
                --cloi-accent: #2563eb;
                --cloi-accent-hover: #1d4ed8;
                position: fixed;
                z-index: 2147483000;
                display: none;
                flex-direction: column;
                width: 380px;
                min-height: 220px;
                overflow: hidden;
                border: 1px solid var(--cloi-border);
                border-radius: 12px;
                background: var(--cloi-bg);
                color: var(--cloi-text);
                box-shadow: 0 18px 50px rgba(15, 23, 42, .24);
                font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "Noto Sans KR", sans-serif;
                box-sizing: border-box;
            }
            #${PANEL_ID}.cloi-open { display: flex; }
            #${PANEL_ID} * { box-sizing: border-box; }

            #${PANEL_ID} .cloi-search-wrap {
                flex: 0 0 auto;
                padding: 12px;
                border-bottom: 1px solid var(--cloi-border);
                background: var(--cloi-bg);
            }
            #${PANEL_ID} .cloi-search-row {
                display: grid;
                grid-template-columns: minmax(0, 1fr) auto;
                align-items: center;
                gap: 8px;
            }
            #${PANEL_ID} .cloi-search {
                width: 100%;
                height: 38px;
                padding: 0 11px;
                border: 1px solid var(--cloi-border);
                border-radius: 8px;
                outline: none;
                background: var(--cloi-sub-bg);
                color: var(--cloi-text);
                font: 400 13px/1.4 inherit;
            }
            #${PANEL_ID} .cloi-search:focus {
                border-color: var(--cloi-accent);
                box-shadow: 0 0 0 3px rgba(37, 99, 235, .13);
            }
            #${PANEL_ID} .cloi-search::placeholder { color: var(--cloi-muted); }
            #${PANEL_ID} .cloi-settings-toggle {
                height: 38px;
                padding: 0 11px;
                border: 1px solid var(--cloi-border);
                border-radius: 8px;
                background: var(--cloi-sub-bg);
                color: var(--cloi-text);
                font: 600 12px/1 inherit;
                white-space: nowrap;
                cursor: pointer;
            }
            #${PANEL_ID} .cloi-settings-toggle:hover,
            #${PANEL_ID} .cloi-settings-toggle[aria-expanded="true"] {
                border-color: var(--cloi-accent);
                color: var(--cloi-accent);
            }
            #${PANEL_ID} .cloi-settings-box {
                display: none;
                margin-top: 10px;
                padding: 11px;
                border: 1px solid var(--cloi-border);
                border-radius: 9px;
                background: var(--cloi-sub-bg);
            }
            #${PANEL_ID} .cloi-settings-box.cloi-settings-open { display: block; }
            #${PANEL_ID} .cloi-settings-field + .cloi-settings-field {
                margin-top: 12px;
            }
            #${PANEL_ID} .cloi-settings-label {
                display: block;
                margin-bottom: 7px;
                color: var(--cloi-text);
                font-size: 12px;
                font-weight: 700;
            }
            #${PANEL_ID} .cloi-settings-input {
                display: block;
                width: 100%;
                min-height: 72px;
                padding: 9px 10px;
                resize: vertical;
                border: 1px solid var(--cloi-border);
                border-radius: 8px;
                outline: none;
                background: var(--cloi-bg);
                color: var(--cloi-text);
                font: 400 12.5px/1.5 inherit;
            }
            #${PANEL_ID} .cloi-settings-input:focus,
            #${PANEL_ID} .cloi-settings-select:focus {
                border-color: var(--cloi-accent);
                box-shadow: 0 0 0 3px rgba(37, 99, 235, .13);
            }
            #${PANEL_ID} .cloi-settings-select {
                display: block;
                width: 100%;
                height: 38px;
                padding: 0 10px;
                border: 1px solid var(--cloi-border);
                border-radius: 8px;
                outline: none;
                background: var(--cloi-bg);
                color: var(--cloi-text);
                font: 500 12.5px/1.4 inherit;
            }
            #${PANEL_ID} .cloi-settings-toggle-row {
                display: flex;
                align-items: center;
                justify-content: space-between;
                gap: 12px;
                min-height: 42px;
                padding: 8px 10px;
                border: 1px solid var(--cloi-border);
                border-radius: 8px;
                background: var(--cloi-bg);
                cursor: pointer;
            }
            #${PANEL_ID} .cloi-settings-toggle-text {
                min-width: 0;
                color: var(--cloi-text);
                font-size: 12.5px;
                font-weight: 600;
                line-height: 1.4;
            }
            #${PANEL_ID} .cloi-settings-checkbox {
                flex: 0 0 auto;
                width: 18px;
                height: 18px;
                margin: 0;
                accent-color: var(--cloi-accent);
                cursor: pointer;
            }
            #${PANEL_ID} .cloi-settings-help {
                margin: 7px 0 9px;
                color: var(--cloi-muted);
                font-size: 11px;
                line-height: 1.45;
            }
            #${PANEL_ID} .cloi-settings-actions {
                display: flex;
                justify-content: flex-end;
                gap: 7px;
            }
            #${PANEL_ID} .cloi-settings-action {
                height: 31px;
                padding: 0 10px;
                border: 1px solid var(--cloi-border);
                border-radius: 7px;
                background: var(--cloi-bg);
                color: var(--cloi-text);
                font: 600 11.5px/1 inherit;
                cursor: pointer;
            }
            #${PANEL_ID} .cloi-settings-action:hover { background: var(--cloi-hover); }
            #${PANEL_ID} .cloi-settings-save {
                border-color: var(--cloi-accent);
                background: var(--cloi-accent);
                color: #fff;
            }
            #${PANEL_ID} .cloi-settings-save:hover { background: var(--cloi-accent-hover); }

            #${PANEL_ID} .cloi-list {
                flex: 1 1 auto;
                min-height: 0;
                overflow-y: auto;
                overscroll-behavior: contain;
                background: var(--cloi-bg);
            }
            #${PANEL_ID} .cloi-state {
                padding: 28px 18px;
                color: var(--cloi-muted);
                font-size: 13px;
                line-height: 1.55;
                text-align: center;
                white-space: pre-wrap;
            }
            #${PANEL_ID} .cloi-pagination {
                flex: 0 0 auto;
                display: none;
                align-items: center;
                justify-content: center;
                gap: 5px;
                min-height: 44px;
                padding: 7px 10px;
                overflow-x: auto;
                border-top: 1px solid var(--cloi-border);
                background: var(--cloi-sub-bg);
                scrollbar-width: thin;
            }
            #${PANEL_ID} .cloi-pagination.cloi-pagination-visible { display: flex; }
            #${PANEL_ID} .cloi-page-button {
                flex: 0 0 auto;
                min-width: 30px;
                height: 30px;
                padding: 0 8px;
                border: 1px solid var(--cloi-border);
                border-radius: 7px;
                background: var(--cloi-bg);
                color: var(--cloi-text);
                font: 600 11.5px/1 inherit;
                cursor: pointer;
            }
            #${PANEL_ID} .cloi-page-button:hover:not(:disabled) {
                border-color: var(--cloi-accent);
                color: var(--cloi-accent);
            }
            #${PANEL_ID} .cloi-page-button.cloi-page-active {
                border-color: var(--cloi-accent);
                background: var(--cloi-accent);
                color: #fff;
                cursor: default;
            }
            #${PANEL_ID} .cloi-page-button:disabled {
                opacity: .42;
                cursor: not-allowed;
            }
            #${PANEL_ID} .cloi-page-ellipsis {
                flex: 0 0 auto;
                min-width: 18px;
                color: var(--cloi-muted);
                font-size: 12px;
                text-align: center;
            }
            #${PANEL_ID} .cloi-item {
                border-bottom: 1px solid var(--cloi-border);
                background: var(--cloi-bg);
            }
            #${PANEL_ID} .cloi-item:last-child { border-bottom: 0; }
            #${PANEL_ID} .cloi-item-head {
                display: grid;
                grid-template-columns: 24px minmax(0, 1fr) 22px;
                align-items: center;
                gap: 7px;
                min-height: 44px;
                padding: 4px 10px;
            }
            #${PANEL_ID} .cloi-check {
                width: 16px;
                height: 16px;
                margin: 0;
                accent-color: var(--cloi-accent);
                cursor: pointer;
            }
            #${PANEL_ID} .cloi-title {
                min-width: 0;
                padding: 8px 2px;
                overflow: hidden;
                border: 0;
                background: transparent;
                color: var(--cloi-text);
                font: 600 13px/1.35 inherit;
                text-align: left;
                text-overflow: ellipsis;
                white-space: nowrap;
                cursor: pointer;
            }
            #${PANEL_ID} .cloi-title:hover { color: var(--cloi-accent); }
            #${PANEL_ID} .cloi-arrow {
                border: 0;
                background: transparent;
                color: var(--cloi-muted);
                font-size: 16px;
                line-height: 1;
                cursor: pointer;
                transition: transform .15s ease;
            }
            #${PANEL_ID} .cloi-item.cloi-expanded .cloi-arrow { transform: rotate(180deg); }
            #${PANEL_ID} .cloi-detail {
                display: none;
                padding: 0 14px 12px 41px;
                color: var(--cloi-text);
                font-size: 12.5px;
                line-height: 1.55;
                white-space: pre-wrap;
                overflow-wrap: anywhere;
            }
            #${PANEL_ID} .cloi-item.cloi-expanded .cloi-detail { display: block; }

            #${PANEL_ID} .cloi-footer {
                flex: 0 0 auto;
                display: grid;
                grid-template-columns: minmax(0, 1fr) auto;
                align-items: center;
                gap: 10px;
                padding: 11px 12px;
                border-top: 1px solid var(--cloi-border);
                background: var(--cloi-sub-bg);
            }
            #${PANEL_ID} .cloi-count {
                min-width: 0;
                overflow: hidden;
                color: var(--cloi-muted);
                font-size: 12px;
                text-overflow: ellipsis;
                white-space: nowrap;
            }
            #${PANEL_ID} .cloi-insert {
                height: 36px;
                min-width: 78px;
                padding: 0 15px;
                border: 0;
                border-radius: 8px;
                background: var(--cloi-accent);
                color: #ffffff;
                font: 700 13px/1 inherit;
                cursor: pointer;
            }
            #${PANEL_ID} .cloi-insert:hover:not(:disabled) { background: var(--cloi-accent-hover); }
            #${PANEL_ID} .cloi-insert:disabled { opacity: .48; cursor: not-allowed; }

            .cloi-toast {
                position: fixed;
                left: 50%;
                top: 18px;
                z-index: 2147483647;
                max-width: min(520px, calc(100vw - 24px));
                padding: 11px 15px;
                border-radius: 9px;
                background: rgba(30, 41, 59, .96);
                color: #ffffff;
                box-shadow: 0 8px 24px rgba(0, 0, 0, .25);
                font: 600 13px/1.45 -apple-system, BlinkMacSystemFont, "Segoe UI", "Noto Sans KR", sans-serif;
                text-align: center;
                transform: translate(-50%, -10px);
                opacity: 0;
                pointer-events: none;
                transition: opacity .16s ease, transform .16s ease;
                white-space: pre-wrap;
            }
            .cloi-toast.cloi-show { opacity: 1; transform: translate(-50%, 0); }
            .cloi-toast.cloi-error { background: rgba(153, 27, 27, .97); }

            body[data-theme="dark"] #${BUTTON_ID},
            html.dark #${BUTTON_ID} {
                --cloi-button-bg: rgba(46, 45, 43, .96);
                --cloi-button-text: #f0efeb;
                --cloi-button-hover: #42413d;
                --cloi-button-active: #4b4a46;
                border-color: #56544f;
            }
            body[data-theme="dark"] #${PANEL_ID},
            html.dark #${PANEL_ID} {
                --cloi-bg: #242321;
                --cloi-sub-bg: #2e2d2b;
                --cloi-text: #f0efeb;
                --cloi-muted: #aaa8a2;
                --cloi-border: #46443f;
                --cloi-hover: #363532;
                --cloi-accent: #5b8def;
                --cloi-accent-hover: #76a0f4;
            }

            @media (max-width: 600px) {
                #${BUTTON_ID} { height: 34px; padding: 0 9px; font-size: 12px; }
                #${PANEL_ID} { width: calc(100vw - 16px); border-radius: 10px; }
            }
        `;
        document.head.appendChild(style);
    }

    function isVisible(element) {
        if (!element || !element.isConnected) return false;
        const style = getComputedStyle(element);
        if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) return false;
        const rect = element.getBoundingClientRect();
        return rect.width > 1 && rect.height > 1;
    }

    function isBadHeaderContainer(element) {
        return !element
            || !element.isConnected
            || !!element.closest(`#${PANEL_ID}, [data-message-group-id], .ProseMirror, textarea, input, [role="dialog"]`);
    }

    function isLikelyHeaderContainer(element) {
        if (isBadHeaderContainer(element)) return false;
        const buttons = element.querySelectorAll(':scope > button, :scope > * > button, button');
        if (buttons.length < 1) return false;

        const text = String(element.textContent || '').replace(/\s+/g, ' ').trim();
        if (text.length > 150) return false;

        try {
            const rect = element.getBoundingClientRect();
            if (rect.top > 200 || rect.bottom < 0 || rect.width < 100) return false;
        } catch (_) {
            return false;
        }
        return true;
    }

    function findHeaderContainer() {
        const directSelectors = [
            '.absolute.z-\\[5\\] .flex.gap-3.items-center',
            'header .flex.gap-3.items-center',
            'header .flex.items-center',
            '[class*="z-"] .flex.gap-3.items-center'
        ];

        for (const selector of directSelectors) {
            const element = document.querySelector(selector);
            if (isLikelyHeaderContainer(element)) return element;
        }

        const anchorSelectors = [
            'button[aria-label="엔딩 힌트"]',
            'button[aria-label*="엔딩"]',
            'button[aria-label*="힌트"]',
            'button[aria-label*="공유"]',
            'button[aria-label*="설정"]',
            'button[aria-label*="메뉴"]'
        ];

        for (const selector of anchorSelectors) {
            const anchor = document.querySelector(selector);
            if (!anchor) continue;
            const candidates = [
                anchor.parentElement,
                anchor.closest('.flex.gap-3.items-center'),
                anchor.closest('.flex.items-center'),
                anchor.closest('[class*="items-center"]')
            ];
            const found = candidates.find(isLikelyHeaderContainer);
            if (found) return found;
        }

        const candidates = Array.from(document.querySelectorAll(
            'header .flex, header [class*="items-center"], .absolute [class*="items-center"], [class*="z-"] [class*="items-center"]'
        )).filter(isLikelyHeaderContainer);

        candidates.sort((a, b) => {
            const ar = a.getBoundingClientRect();
            const br = b.getBoundingClientRect();
            return (ar.top - br.top) || (br.right - ar.right);
        });
        return candidates[0] || null;
    }

    function createPanel() {
        if (state.panel?.isConnected) return state.panel;
        document.getElementById(PANEL_ID)?.remove();

        const panel = document.createElement('section');
        panel.id = PANEL_ID;
        panel.setAttribute('role', 'dialog');
        panel.setAttribute('aria-label', '장기기억 선택 목록');
        panel.innerHTML = `
            <div class="cloi-search-wrap">
                <div class="cloi-search-row">
                    <input class="cloi-search" type="search" placeholder="제목 또는 본문 키워드 검색" autocomplete="off" spellcheck="false">
                    <button class="cloi-settings-toggle" type="button" aria-expanded="false">⚙ 설정</button>
                </div>
                <div class="cloi-settings-box" aria-hidden="true">
                    <div class="cloi-settings-field">
                        <label class="cloi-settings-label" for="${SCRIPT_ID}-prefix-input">앞 문구</label>
                        <textarea id="${SCRIPT_ID}-prefix-input" class="cloi-settings-input cloi-prefix-input" maxlength="1000" spellcheck="false"></textarea>
                        <div class="cloi-settings-help">기억 앞에 그대로 이어 붙습니다. 줄바꿈이 필요하면 문구 끝에서 Enter를 입력하고, 별표 등 기호도 직접 입력하세요.</div>
                    </div>
                    <div class="cloi-settings-field">
                        <label class="cloi-settings-label" for="${SCRIPT_ID}-suffix-input">뒤 문구</label>
                        <textarea id="${SCRIPT_ID}-suffix-input" class="cloi-settings-input cloi-suffix-input" maxlength="1000" spellcheck="false"></textarea>
                        <div class="cloi-settings-help">기억 뒤에 그대로 이어 붙습니다. 줄바꿈이 필요하면 문구 앞에서 Enter를 입력하세요. 필요하지 않으면 비워 두세요.</div>
                    </div>
                    <div class="cloi-settings-field">
                        <label class="cloi-settings-label" for="${SCRIPT_ID}-page-size">목록 표시 단위</label>
                        <select id="${SCRIPT_ID}-page-size" class="cloi-settings-select cloi-page-size">
                            <option value="30">30개씩</option>
                            <option value="50">50개씩</option>
                            <option value="100">100개씩</option>
                        </select>
                        <div class="cloi-settings-help">한 페이지에 표시할 기억 개수입니다. 페이지 번호를 눌러 다음 목록으로 이동합니다.</div>
                    </div>
                    <div class="cloi-settings-field">
                        <span class="cloi-settings-label">삽입 형식</span>
                        <label class="cloi-settings-toggle-row" for="${SCRIPT_ID}-flatten-memories">
                            <span class="cloi-settings-toggle-text">기억 제목·내용의 줄바꿈 제거</span>
                            <input id="${SCRIPT_ID}-flatten-memories" class="cloi-settings-checkbox cloi-flatten-memories" type="checkbox">
                        </label>
                        <div class="cloi-settings-help">켜면 제목과 본문 안의 줄바꿈을 공백으로 바꾸고 선택한 기억들을 한 줄로 이어 붙입니다. 앞·뒤 문구의 줄바꿈은 유지됩니다.</div>
                    </div>
                    <div class="cloi-settings-actions">
                        <button class="cloi-settings-action cloi-settings-reset" type="button">초기화</button>
                        <button class="cloi-settings-action cloi-settings-cancel" type="button">취소</button>
                        <button class="cloi-settings-action cloi-settings-save" type="button">저장</button>
                    </div>
                </div>
            </div>
            <div class="cloi-list"></div>
            <nav class="cloi-pagination" aria-label="장기기억 페이지"></nav>
            <div class="cloi-footer">
                <div class="cloi-count">0개 선택</div>
                <button class="cloi-insert" type="button" disabled>삽입</button>
            </div>
        `;

        panel.addEventListener('pointerdown', event => event.stopPropagation());
        panel.querySelector('.cloi-search').addEventListener('input', event => {
            state.query = event.target.value;
            state.currentPage = 1;
            const list = panel.querySelector('.cloi-list');
            if (list) list.scrollTop = 0;
            renderList();
        });
        panel.querySelector('.cloi-settings-toggle').addEventListener('click', toggleSettings);
        panel.querySelector('.cloi-settings-save').addEventListener('click', saveSettingsFromPanel);
        panel.querySelector('.cloi-settings-cancel').addEventListener('click', closeSettings);
        panel.querySelector('.cloi-settings-reset').addEventListener('click', () => {
            const preservedPageSize = state.pageSize;
            resetTextSettings();
            fillSettingsInputs(panel);
            const pageSizeSelect = panel.querySelector('.cloi-page-size');
            if (pageSizeSelect) pageSizeSelect.value = String(preservedPageSize);
            showToast('앞·뒤 문구만 기본값으로 되돌렸습니다. 목록 표시 단위는 유지됩니다.');
        });
        panel.querySelectorAll('.cloi-settings-input').forEach(input => {
            input.addEventListener('keydown', event => {
                if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
                    event.preventDefault();
                    saveSettingsFromPanel();
                }
            });
        });
        panel.querySelector('.cloi-insert').addEventListener('click', insertSelectedMemories);

        document.body.appendChild(panel);
        state.panel = panel;
        return panel;
    }

    function fillSettingsInputs(panel = state.panel) {
        if (!panel) return;
        const prefixInput = panel.querySelector('.cloi-prefix-input');
        const suffixInput = panel.querySelector('.cloi-suffix-input');
        const pageSizeSelect = panel.querySelector('.cloi-page-size');
        const flattenCheckbox = panel.querySelector('.cloi-flatten-memories');
        if (prefixInput) prefixInput.value = state.oocPrefix;
        if (suffixInput) suffixInput.value = state.oocSuffix;
        if (pageSizeSelect) pageSizeSelect.value = String(state.pageSize);
        if (flattenCheckbox) flattenCheckbox.checked = state.flattenMemories;
    }

    function openSettings() {
        const panel = createPanel();
        const box = panel.querySelector('.cloi-settings-box');
        const toggle = panel.querySelector('.cloi-settings-toggle');
        const input = panel.querySelector('.cloi-prefix-input');
        state.settingsOpen = true;
        fillSettingsInputs(panel);
        box.classList.add('cloi-settings-open');
        box.setAttribute('aria-hidden', 'false');
        toggle.setAttribute('aria-expanded', 'true');
        requestAnimationFrame(() => {
            input.focus({ preventScroll: true });
            input.setSelectionRange(input.value.length, input.value.length);
            positionPanel();
        });
    }

    function closeSettings() {
        const panel = state.panel;
        state.settingsOpen = false;
        if (!panel) return;
        const box = panel.querySelector('.cloi-settings-box');
        const toggle = panel.querySelector('.cloi-settings-toggle');
        box?.classList.remove('cloi-settings-open');
        box?.setAttribute('aria-hidden', 'true');
        toggle?.setAttribute('aria-expanded', 'false');
        positionPanel();
    }

    function toggleSettings() {
        if (state.settingsOpen) closeSettings();
        else openSettings();
    }

    function saveSettingsFromPanel() {
        const panel = state.panel;
        const prefixInput = panel?.querySelector('.cloi-prefix-input');
        const suffixInput = panel?.querySelector('.cloi-suffix-input');
        const pageSizeSelect = panel?.querySelector('.cloi-page-size');
        const flattenCheckbox = panel?.querySelector('.cloi-flatten-memories');
        if (!prefixInput || !suffixInput || !pageSizeSelect || !flattenCheckbox) return;

        try {
            saveSettings(prefixInput.value, suffixInput.value, pageSizeSelect.value, flattenCheckbox.checked);
            fillSettingsInputs(panel);
            state.currentPage = 1;
            const list = panel.querySelector('.cloi-list');
            if (list) list.scrollTop = 0;
            renderList();
            closeSettings();
            showToast('앞·뒤 문구, 목록 표시 단위와 삽입 형식을 저장했습니다.');
        } catch (error) {
            showToast(error.message, true);
            prefixInput.focus();
        }
    }

    function createHeaderButton() {
        const button = document.createElement('button');
        button.id = BUTTON_ID;
        button.type = 'button';
        button.textContent = '기억 삽입';
        button.title = '장기기억을 선택해 채팅 입력칸에 삽입';
        button.setAttribute('aria-haspopup', 'dialog');
        button.setAttribute('aria-expanded', 'false');
        button.addEventListener('click', event => {
            event.preventDefault();
            event.stopPropagation();
            togglePanel();
        });
        return button;
    }

    function removeDuplicateButtons(keep = null) {
        document.querySelectorAll(`#${CSS.escape(BUTTON_ID)}`).forEach(button => {
            if (button !== keep) button.remove();
        });
    }

    function injectButton() {
        if (!isChatPage()) {
            closePanel();
            removeDuplicateButtons();
            state.button = null;
            return false;
        }

        const header = findHeaderContainer();
        if (!header) return false;

        const existing = header.querySelector(`#${CSS.escape(BUTTON_ID)}`);
        if (existing) {
            state.button = existing;
            removeDuplicateButtons(existing);
            return true;
        }

        removeDuplicateButtons();
        const button = createHeaderButton();
        header.prepend(button);
        state.button = button;
        return true;
    }

    function positionPanel() {
        const panel = state.panel;
        const button = state.button;
        if (!panel?.classList.contains('cloi-open') || !button?.isConnected) return;

        const rect = button.getBoundingClientRect();
        const viewportWidth = document.documentElement.clientWidth || window.innerWidth;
        const viewportHeight = window.innerHeight;
        const margin = 8;
        const width = Math.min(380, viewportWidth - margin * 2);
        const left = Math.max(margin, Math.min(rect.right - width, viewportWidth - width - margin));
        const top = Math.max(margin, rect.bottom + 7);
        const availableHeight = Math.max(150, viewportHeight - top - margin);

        panel.style.width = `${width}px`;
        panel.style.left = `${left}px`;
        panel.style.top = `${top}px`;
        panel.style.maxHeight = `${availableHeight}px`;
    }

    function closePanel() {
        closeSettings();
        if (state.panel) state.panel.classList.remove('cloi-open');
        if (state.button?.isConnected) state.button.setAttribute('aria-expanded', 'false');
    }

    async function openPanel() {
        const panel = createPanel();
        panel.classList.add('cloi-open');
        state.button?.setAttribute('aria-expanded', 'true');
        positionPanel();

        state.query = '';
        state.currentPage = 1;
        closeSettings();
        state.selectedIds.clear();
        state.expandedIds.clear();
        const search = panel.querySelector('.cloi-search');
        search.value = '';
        search.focus({ preventScroll: true });

        await loadSummaries();
    }

    function togglePanel() {
        const panel = createPanel();
        if (panel.classList.contains('cloi-open')) {
            closePanel();
        } else {
            openPanel();
        }
    }

    function normalizeSearchText(text) {
        return String(text || '').normalize('NFKC').toLocaleLowerCase('ko-KR');
    }

    function getFilteredSummaries() {
        const query = normalizeSearchText(state.query.trim());
        if (!query) return state.summaries;

        const titleMatches = [];
        const bodyMatches = [];

        for (const item of state.summaries) {
            const title = normalizeSearchText(item.title);
            const summary = normalizeSearchText(item.summary);
            if (title.includes(query)) titleMatches.push(item);
            else if (summary.includes(query)) bodyMatches.push(item);
        }

        return [...titleMatches, ...bodyMatches];
    }

    function getPageCount(itemCount) {
        return Math.max(1, Math.ceil(itemCount / state.pageSize));
    }

    function clampCurrentPage(itemCount) {
        const totalPages = getPageCount(itemCount);
        state.currentPage = Math.min(Math.max(1, state.currentPage), totalPages);
        return totalPages;
    }

    function getPaginationItems(currentPage, totalPages) {
        if (totalPages <= 7) {
            return Array.from({ length: totalPages }, (_, index) => index + 1);
        }

        let start = Math.max(2, currentPage - 2);
        let end = Math.min(totalPages - 1, currentPage + 2);

        if (currentPage <= 4) end = Math.min(totalPages - 1, 6);
        if (currentPage >= totalPages - 3) start = Math.max(2, totalPages - 5);

        const items = [1];
        if (start > 2) items.push('ellipsis-left');
        for (let page = start; page <= end; page += 1) items.push(page);
        if (end < totalPages - 1) items.push('ellipsis-right');
        items.push(totalPages);
        return items;
    }

    function goToPage(page) {
        const filteredCount = getFilteredSummaries().length;
        const totalPages = getPageCount(filteredCount);
        const nextPage = Math.min(Math.max(1, Number(page) || 1), totalPages);
        if (nextPage === state.currentPage) return;

        state.currentPage = nextPage;
        renderList();
        const list = state.panel?.querySelector('.cloi-list');
        if (list) list.scrollTop = 0;
    }

    function createPageButton(label, page, options = {}) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'cloi-page-button';
        button.textContent = label;
        button.disabled = Boolean(options.disabled);
        if (options.active) {
            button.classList.add('cloi-page-active');
            button.setAttribute('aria-current', 'page');
        }
        if (options.ariaLabel) button.setAttribute('aria-label', options.ariaLabel);
        if (!button.disabled && !options.active) button.addEventListener('click', () => goToPage(page));
        return button;
    }

    function renderPagination(filteredCount) {
        const panel = createPanel();
        const pagination = panel.querySelector('.cloi-pagination');
        pagination.replaceChildren();

        if (state.loading || filteredCount === 0) {
            pagination.classList.remove('cloi-pagination-visible');
            return;
        }

        const totalPages = clampCurrentPage(filteredCount);
        if (totalPages <= 1) {
            pagination.classList.remove('cloi-pagination-visible');
            return;
        }

        pagination.classList.add('cloi-pagination-visible');
        pagination.appendChild(createPageButton('‹', state.currentPage - 1, {
            disabled: state.currentPage <= 1,
            ariaLabel: '이전 페이지'
        }));

        for (const item of getPaginationItems(state.currentPage, totalPages)) {
            if (typeof item === 'string') {
                const ellipsis = document.createElement('span');
                ellipsis.className = 'cloi-page-ellipsis';
                ellipsis.textContent = '…';
                ellipsis.setAttribute('aria-hidden', 'true');
                pagination.appendChild(ellipsis);
                continue;
            }

            pagination.appendChild(createPageButton(String(item), item, {
                active: item === state.currentPage,
                ariaLabel: `${item}페이지`
            }));
        }

        pagination.appendChild(createPageButton('›', state.currentPage + 1, {
            disabled: state.currentPage >= totalPages,
            ariaLabel: '다음 페이지'
        }));
    }

    function renderList(message = null) {
        const panel = createPanel();
        const list = panel.querySelector('.cloi-list');
        const count = panel.querySelector('.cloi-count');
        const insertButton = panel.querySelector('.cloi-insert');

        list.replaceChildren();
        let filteredCount = 0;
        let displayedCount = 0;
        let rangeStart = 0;
        let rangeEnd = 0;
        let totalPages = 1;

        if (message) {
            const stateBox = document.createElement('div');
            stateBox.className = 'cloi-state';
            stateBox.textContent = message;
            list.appendChild(stateBox);
        } else {
            const filtered = getFilteredSummaries();
            filteredCount = filtered.length;
            totalPages = clampCurrentPage(filteredCount);
            rangeStart = (state.currentPage - 1) * state.pageSize;
            const visible = filtered.slice(rangeStart, rangeStart + state.pageSize);
            displayedCount = visible.length;
            rangeEnd = rangeStart + displayedCount;

            if (filtered.length === 0) {
                const empty = document.createElement('div');
                empty.className = 'cloi-state';
                empty.textContent = state.summaries.length === 0
                    ? '등록된 장기기억이 없습니다.'
                    : '검색어와 일치하는 장기기억이 없습니다.';
                list.appendChild(empty);
            } else {
                const fragment = document.createDocumentFragment();
                for (const item of visible) fragment.appendChild(createMemoryItem(item));
                list.appendChild(fragment);
            }
        }

        renderPagination(filteredCount);

        const selectedCount = state.selectedIds.size;
        count.textContent = state.loading
            ? '장기기억 불러오는 중'
            : filteredCount > 0
                ? `${selectedCount}개 선택 · ${state.currentPage}/${totalPages}페이지 · ${rangeStart + 1}-${rangeEnd}/${filteredCount} · 전체 ${state.summaries.length}개`
                : `${selectedCount}개 선택 · 전체 ${state.summaries.length}개`;
        insertButton.disabled = state.loading || selectedCount === 0;
    }

    function createMemoryItem(item) {
        const article = document.createElement('article');
        article.className = 'cloi-item';
        article.dataset.memoryId = item.id;
        if (state.expandedIds.has(item.id)) article.classList.add('cloi-expanded');

        const head = document.createElement('div');
        head.className = 'cloi-item-head';

        const checkbox = document.createElement('input');
        checkbox.className = 'cloi-check';
        checkbox.type = 'checkbox';
        checkbox.checked = state.selectedIds.has(item.id);
        checkbox.setAttribute('aria-label', `${item.title} 선택`);
        checkbox.addEventListener('change', () => {
            if (checkbox.checked) state.selectedIds.add(item.id);
            else state.selectedIds.delete(item.id);
            updateFooter();
        });

        const title = document.createElement('button');
        title.className = 'cloi-title';
        title.type = 'button';
        title.textContent = item.title;
        title.title = item.title;
        title.setAttribute('aria-expanded', String(state.expandedIds.has(item.id)));

        const arrow = document.createElement('button');
        arrow.className = 'cloi-arrow';
        arrow.type = 'button';
        arrow.textContent = '⌄';
        arrow.setAttribute('aria-label', `${item.title} 내용 열기`);

        const detail = document.createElement('div');
        detail.className = 'cloi-detail';
        detail.textContent = item.summary || '(내용 없음)';

        const toggle = () => {
            if (state.expandedIds.has(item.id)) state.expandedIds.delete(item.id);
            else state.expandedIds.add(item.id);
            const expanded = state.expandedIds.has(item.id);
            article.classList.toggle('cloi-expanded', expanded);
            title.setAttribute('aria-expanded', String(expanded));
            arrow.setAttribute('aria-label', `${item.title} 내용 ${expanded ? '닫기' : '열기'}`);
        };

        title.addEventListener('click', toggle);
        arrow.addEventListener('click', toggle);

        head.append(checkbox, title, arrow);
        article.append(head, detail);
        return article;
    }

    function updateFooter() {
        const panel = state.panel;
        if (!panel) return;
        const selectedCount = state.selectedIds.size;
        const filteredCount = getFilteredSummaries().length;
        const totalPages = clampCurrentPage(filteredCount);
        const rangeStart = filteredCount > 0 ? (state.currentPage - 1) * state.pageSize : 0;
        const rangeEnd = Math.min(filteredCount, rangeStart + state.pageSize);
        panel.querySelector('.cloi-count').textContent = filteredCount > 0
            ? `${selectedCount}개 선택 · ${state.currentPage}/${totalPages}페이지 · ${rangeStart + 1}-${rangeEnd}/${filteredCount} · 전체 ${state.summaries.length}개`
            : `${selectedCount}개 선택 · 전체 ${state.summaries.length}개`;
        panel.querySelector('.cloi-insert').disabled = state.loading || selectedCount === 0;
    }

    async function loadSummaries() {
        state.abortController?.abort();
        const controller = new AbortController();
        state.abortController = controller;
        const serial = ++state.requestSerial;
        state.loading = true;
        state.summaries = [];
        state.currentPage = 1;
        renderList('장기기억을 불러오는 중입니다.');

        try {
            const summaries = await fetchAllLongTermSummaries(controller.signal);
            if (serial !== state.requestSerial) return;
            state.summaries = summaries;
            state.loading = false;
            renderList();
        } catch (error) {
            if (error?.name === 'AbortError' || serial !== state.requestSerial) return;
            state.loading = false;
            state.summaries = [];
            renderList(`장기기억을 불러오지 못했습니다.\n${error.message}`);
            showToast(error.message, true);
        }
    }

    function removeLineBreaks(text) {
        return String(text ?? '')
            .replace(/\r\n?/g, '\n')
            .replace(/[ \t]*\n+[ \t]*/g, ' ')
            .replace(/[ \t]{2,}/g, ' ')
            .trim();
    }

    function formatSelectedMemories(items) {
        const memories = state.flattenMemories
            ? items.map(item => {
                const title = removeLineBreaks(item.title || '제목 없음');
                const body = removeLineBreaks(item.summary || '(내용 없음)');
                return `[${title}] ${body}`;
            }).join(' ')
            : items.map(item => {
                const title = item.title || '제목 없음';
                const body = item.summary || '(내용 없음)';
                return `[${title}]\n${body}`;
            }).join('\n\n');

        // 앞 문구·기억·뒤 문구 사이에는 자동 줄바꿈을 넣지 않습니다.
        // 줄바꿈 제거 설정은 기억 제목과 본문에만 적용됩니다.
        return `${state.oocPrefix}${memories}${state.oocSuffix}`;
    }

    function getExistingInputText(input) {
        if (input instanceof HTMLTextAreaElement || input instanceof HTMLInputElement) return input.value || '';
        return (input.innerText || input.textContent || '').replace(/\u00a0/g, '');
    }

    function findChatInput() {
        const selectors = [
            'textarea:not([readonly]):not([disabled])',
            '.ProseMirror[contenteditable="true"]',
            '[contenteditable="true"][role="textbox"]',
            '[contenteditable="true"]'
        ];

        const candidates = Array.from(new Set(selectors.flatMap(selector => Array.from(document.querySelectorAll(selector)))))
            .filter(element => {
                if (!isVisible(element)) return false;
                if (element.closest(`#${PANEL_ID}, [role="dialog"], .crack-ext-ai-modal, .crack-ext-ai-overlay`)) return false;
                if (element.getAttribute('aria-hidden') === 'true') return false;
                return true;
            });

        if (candidates.length === 0) return null;

        const active = document.activeElement;
        const score = element => {
            const rect = element.getBoundingClientRect();
            const attributes = [
                element.getAttribute('placeholder'),
                element.getAttribute('aria-label'),
                element.getAttribute('data-placeholder'),
                element.className
            ].filter(Boolean).join(' ');

            let value = 0;
            if (element === active) value += 180;
            if (element.classList?.contains('ProseMirror')) value += 120;
            if (/메시지|입력|대화|말을 입력|message|chat/i.test(attributes)) value += 110;
            if (element.getAttribute('role') === 'textbox') value += 35;
            if (rect.top > window.innerHeight * 0.45) value += 70;
            if (rect.bottom > window.innerHeight * 0.7) value += 45;
            if (rect.width > 250) value += 30;
            if (element.closest('form')) value += 25;
            if (rect.top < 160) value -= 100;
            return value;
        };

        candidates.sort((a, b) => score(b) - score(a));
        return candidates[0];
    }

    function dispatchInputEvents(element, insertedText) {
        try {
            element.dispatchEvent(new InputEvent('input', {
                bubbles: true,
                composed: true,
                inputType: 'insertText',
                data: insertedText
            }));
        } catch (_) {
            element.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
        }
        element.dispatchEvent(new Event('change', { bubbles: true }));
    }

    function getAppendSeparator(previous) {
        if (!previous) return '';
        const trailingNewlines = (String(previous).match(/\n*$/)?.[0] || '').length;
        return '\n'.repeat(Math.max(0, 2 - trailingNewlines));
    }

    function appendToTextarea(textarea, block) {
        const previous = textarea.value || '';
        const separator = getAppendSeparator(previous);
        const nextValue = previous + separator + block;
        const prototype = textarea instanceof HTMLTextAreaElement
            ? HTMLTextAreaElement.prototype
            : HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(prototype, 'value')?.set;

        if (setter) setter.call(textarea, nextValue);
        else textarea.value = nextValue;

        dispatchInputEvents(textarea, separator + block);
        textarea.focus();
        try {
            textarea.setSelectionRange(nextValue.length, nextValue.length);
        } catch (_) {}
    }

    function placeCaretAtEnd(element) {
        const selection = window.getSelection();
        if (!selection) return;
        const range = document.createRange();
        range.selectNodeContents(element);
        range.collapse(false);
        selection.removeAllRanges();
        selection.addRange(range);
    }

    function escapeHtml(text) {
        const div = document.createElement('div');
        div.textContent = String(text || '');
        return div.innerHTML;
    }

    function appendToContentEditable(element, block) {
        element.focus();
        const previous = getExistingInputText(element);
        const separator = getAppendSeparator(previous);
        const insertion = separator + block;
        placeCaretAtEnd(element);

        let inserted = false;
        try {
            inserted = document.execCommand('insertText', false, insertion);
        } catch (_) {
            inserted = false;
        }

        if (!inserted) {
            try {
                const html = escapeHtml(insertion).replace(/\n/g, '<br>');
                inserted = document.execCommand('insertHTML', false, html);
            } catch (_) {
                inserted = false;
            }
        }

        if (!inserted) {
            const fullText = previous + insertion;
            element.replaceChildren();
            const lines = fullText.split('\n');
            lines.forEach((line, index) => {
                const paragraph = document.createElement('p');
                if (line) paragraph.textContent = line;
                else paragraph.appendChild(document.createElement('br'));
                element.appendChild(paragraph);
                if (index === lines.length - 1 && !line) paragraph.appendChild(document.createElement('br'));
            });
            placeCaretAtEnd(element);
        }

        dispatchInputEvents(element, insertion);
    }

    function insertSelectedMemories() {
        const selected = state.summaries.filter(item => state.selectedIds.has(item.id));
        if (selected.length === 0) {
            showToast('삽입할 장기기억을 하나 이상 선택해 주세요.', true);
            return;
        }

        const input = findChatInput();
        if (!input) {
            showToast('현재 채팅 입력칸을 찾지 못했습니다. 입력칸을 한 번 클릭한 뒤 다시 시도해 주세요.', true);
            return;
        }

        const block = formatSelectedMemories(selected);
        if (input instanceof HTMLTextAreaElement || input instanceof HTMLInputElement) {
            appendToTextarea(input, block);
        } else {
            appendToContentEditable(input, block);
        }

        closePanel();
        showToast(`${selected.length}개의 장기기억을 입력칸 끝에 삽입했습니다.`);
    }

    function showToast(message, isError = false) {
        document.querySelectorAll('.cloi-toast').forEach(element => element.remove());
        const toast = document.createElement('div');
        toast.className = `cloi-toast${isError ? ' cloi-error' : ''}`;
        toast.textContent = message;
        document.body.appendChild(toast);
        requestAnimationFrame(() => toast.classList.add('cloi-show'));
        window.setTimeout(() => {
            toast.classList.remove('cloi-show');
            window.setTimeout(() => toast.remove(), 220);
        }, isError ? 4200 : 2400);
    }

    function scheduleInject() {
        if (state.injectRaf) return;
        state.injectRaf = requestAnimationFrame(() => {
            state.injectRaf = 0;
            injectButton();
        });
    }

    function clearInjectionTimers() {
        state.injectionTimers.forEach(timer => clearTimeout(timer));
        state.injectionTimers = [];
    }

    function startTransientObserver() {
        state.transientObserver?.disconnect();
        clearTimeout(state.transientObserverTimer);
        if (!document.body) return;

        state.transientObserver = new MutationObserver(scheduleInject);
        state.transientObserver.observe(document.body, { childList: true, subtree: true });
        state.transientObserverTimer = window.setTimeout(() => {
            state.transientObserver?.disconnect();
            state.transientObserver = null;
        }, TRANSIENT_OBSERVER_MS);
    }

    function runInjectionBurst() {
        clearInjectionTimers();
        for (const delay of ROUTE_RETRY_DELAYS) {
            state.injectionTimers.push(window.setTimeout(scheduleInject, delay));
        }
        startTransientObserver();
    }

    function handleRouteChange() {
        const key = getUrlKey();
        if (key === state.lastUrlKey) return;
        state.lastUrlKey = key;
        ++state.requestSerial;
        state.abortController?.abort();
        state.summaries = [];
        state.currentPage = 1;
        state.selectedIds.clear();
        state.expandedIds.clear();
        closePanel();
        runInjectionBurst();
    }

    function patchHistoryMethod(methodName) {
        const original = history[methodName];
        if (typeof original !== 'function' || original.__cloiPatched) return;
        const patched = function (...args) {
            const result = original.apply(this, args);
            queueMicrotask(handleRouteChange);
            return result;
        };
        patched.__cloiPatched = true;
        history[methodName] = patched;
    }

    function bindGlobalEvents() {
        document.addEventListener('pointerdown', event => {
            const panel = state.panel;
            const button = state.button;
            if (!panel?.classList.contains('cloi-open')) return;
            if (panel.contains(event.target) || button?.contains(event.target)) return;
            closePanel();
        }, true);

        document.addEventListener('keydown', event => {
            if (event.key === 'Escape') closePanel();
        });

        window.addEventListener('resize', positionPanel, { passive: true });
        window.addEventListener('scroll', positionPanel, { passive: true, capture: true });
        window.addEventListener('popstate', handleRouteChange);
        window.addEventListener('hashchange', handleRouteChange);
        window.addEventListener('pageshow', () => {
            handleRouteChange();
            runInjectionBurst();
        });

        document.addEventListener('click', () => {
            if (isChatPage() && !document.getElementById(BUTTON_ID)) runInjectionBurst();
        }, { passive: true });

        patchHistoryMethod('pushState');
        patchHistoryMethod('replaceState');
    }

    function init() {
        injectStyles();
        createPanel();
        bindGlobalEvents();
        scheduleInject();
        runInjectionBurst();
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init, { once: true });
    } else {
        init();
    }
})();
