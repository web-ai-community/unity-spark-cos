
(function() {

    const LOSS_LOG_KEY = "studio_gpu_loss_times";
    const LOSS_WINDOW_MS = 10 * 60 * 1000;
    const REPEATED_LOSSES = 2;
    const LOSS_MARKER_KEY = "studio_gpu_device_lost";
    const MARKER_MESSAGE_MAX = 300;
    const PROBE_DELAY_MS = 1000;
    const PROBE_TIMEOUT_MS = 10000;
    const BUFFER_USAGE_COPY_DST = 8;
    const SAVE_CONFIRM_TIMEOUT_MS = 20000;
    const SAVE_POLL_MS = 250;
    const SAVE_SAFE = "safe";
    const SAVE_UNSAFE = "unsafe";

    let isWindows = false;
    try {
        const uaPlatform = navigator.userAgentData && navigator.userAgentData.platform;
        isWindows = uaPlatform
            ? uaPlatform === 'Windows'
            : /Win/.test(navigator.platform || '') || /Windows/.test(navigator.userAgent || '');
    } catch (e) {
        isWindows = false;
    }
    function detectBrowser() {
        try {
            const ua = navigator.userAgent || '';
            const hints = navigator.userAgentData;
            const brands = hints && Array.isArray(hints.brands)
                ? hints.brands.map((b) => (typeof b === 'object' && b !== null ? String(b.brand) : ''))
                : [];
            const hasBrand = (name) => brands.indexOf(name) !== -1;
            const brave = navigator.brave;

            if (/CriOS\/|FxiOS\/|EdgiOS\/|OPT\//.test(ua)) return 'safari';
            if (/EdgA?\//.test(ua) || hasBrand('Microsoft Edge')) return 'edge';
            if (/OPR\//.test(ua) || hasBrand('Opera') || hasBrand('Opera GX')) return 'opera';
            if ((typeof brave === 'object' && brave !== null) || hasBrand('Brave')) return 'brave';
            if (hasArcPalette()) return 'arc';
            if (hasBrand('Google Chrome')) return 'chrome';
            if (!hints && /Chrome\//.test(ua)) return 'chrome';
            if (/Firefox\//.test(ua)) return 'firefox';
            if (/Safari\//.test(ua) && /Version\//.test(ua) &&
                !/Chrome\/|Chromium\//.test(ua)) return 'safari';
            return 'other';
        } catch (e) {
            return 'other';
        }
    }

    function hasArcPalette() {
        try {
            const doc = typeof document === 'undefined' ? null : document;
            const view = doc && doc.defaultView;
            if (!doc || !doc.documentElement || !view || typeof view.getComputedStyle !== 'function') return false;
            return view.getComputedStyle(doc.documentElement).getPropertyValue('--arc-palette-title').trim() !== '';
        } catch (e) {
            return false;
        }
    }

    const BROWSER_LIST_NAMES = {
        chrome: 'Google Chrome',
        edge: 'Microsoft Edge',
        brave: 'Brave',
        opera: 'Opera',
        arc: 'Arc',
        firefox: 'Firefox',
        safari: 'Safari',
    };

    function browserName() {
        return BROWSER_LIST_NAMES[detectBrowser()] || null;
    }

    function windowsGpuSetting() {
        const browser = browserName() || "your browser";
        return "set " + browser + " to High performance in Windows Settings › System › " +
            "Display › Graphics, then restart it.";
    }

    function restartAdvice() {
        const browser = browserName();
        return browser
            ? "Quit and reopen " + browser + " (all windows) to continue."
            : "Quit and reopen your browser (all windows) to continue.";
    }

    function escapeHtml(text) {
        return String(text)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;');
    }

    const NOTICE_HEADING = (text) =>
        `<div style="font-size: 18px; font-weight: 600; margin-bottom: 16px;">${text}</div>`;
    const NOTICE_BODY = (text) => `<div style="font-size: 14px; color: #bcbcbc;">${text}</div>`;
    const NOTICE_TITLE = NOTICE_HEADING("The graphics device was lost.");
    const NOTICE_TITLE_REPEATED = NOTICE_HEADING("The graphics device keeps getting lost.");

    function noticeDetails(crash) {
        const said = crash.loss.message || crash.loss.reason || 'no message';
        const parts = ["Details: " + escapeHtml(said)];
        if (crash.probe) parts.push("recovery check: " + escapeHtml(crash.probe));
        return `<div style="font-size: 12px; color: #8a8a8a; margin-top: 12px; word-break: break-word;">` +
            parts.join(" &middot; ") + `</div>`;
    }

    const noticeWaiting = (engineIsListening) => NOTICE_TITLE + NOTICE_BODY(
        engineIsListening ? "Saving your work..." : "Checking graphics...");

    function noticeLost(crash, saved) {
        const lines = [];
        if (saved) lines.push("Your work is saved.");
        if (crash.probe === 'recovered') {
            lines.push("Graphics are available again. Reload to continue.");
        } else if (crash.probe === 'unsupported') {
            lines.push("Reload to continue. If this keeps happening, restart your browser.");
        } else {
            lines.push(restartAdvice());
        }
        if (crash.repeated && isWindows) {
            lines.push("If your computer has two graphics cards, " + windowsGpuSetting());
        }
        return (crash.repeated ? NOTICE_TITLE_REPEATED : NOTICE_TITLE) +
            NOTICE_BODY(lines.join("<br>")) + noticeDetails(crash);
    }

    const noticeLostWhileLoading = () =>
        `<div style="font-size: 18px; font-weight: 600; margin-bottom: 16px;">Graphics stopped responding.</div>` +
        NOTICE_BODY("The graphics device stopped responding while loading. Reload the page.<br>" +
            (isWindows
                ? "If this keeps happening and your computer has two graphics cards, " + windowsGpuSetting()
                : "If this keeps happening, restart your browser."));
    const noticeUnsaved = (crash) => NOTICE_TITLE + NOTICE_BODY(
        "Your most recent changes could not be saved.<br>Check your connection, then retry saving.") +
        noticeDetails(crash);
    const noticeRetrying = (crash) => NOTICE_TITLE + NOTICE_BODY("Saving your recent changes...") +
        noticeDetails(crash);
    const RELOAD_ANYWAY_WARNING = "Reload now? Your most recent changes have not been saved " +
        "and will be lost.";
    const STARTUP_GRACE_MS = 8000;
    const startedAt = Date.now();
    let crashInFlight = false;
    let activeNotice = null;
    let noticeViews = 0;

    const SAME_LOSS_WINDOW_MS = 2000;
    let lastLossTakenAt = -Infinity;
    let startupLoss = null;

    let adapterInfo = null;
    let nativeRequestDevice = null;

    function describeAdapter(adapter) {
        try {
            const info = adapter && adapter.info;
            if (!info) return null;
            return {
                vendor: String(info.vendor || ''),
                architecture: String(info.architecture || ''),
                device: String(info.device || ''),
                description: String(info.description || '')
            };
        } catch (e) {
            return null;
        }
    }

    function readLossLog(now) {
        try {
            const parsed = JSON.parse(sessionStorage.getItem(LOSS_LOG_KEY) || '[]');
            if (!Array.isArray(parsed)) return [];
            return parsed.filter((t) => typeof t === 'number' && t <= now && now - t < LOSS_WINDOW_MS);
        } catch (e) {
            return [];
        }
    }

    function recordLoss(loss, counted) {
        const now = Date.now();
        const log = readLossLog(now);
        if (counted) {
            log.push(now);
            try {
                sessionStorage.setItem(LOSS_LOG_KEY, JSON.stringify(log));
            } catch (e) {
            }
        }
        if (loss.source === 'webgl_context') return log.length;
        try {
            sessionStorage.setItem(LOSS_MARKER_KEY, JSON.stringify({
                at: now,
                source: loss.source,
                reason: String(loss.reason || ''),
                message: String(loss.message || '').slice(0, MARKER_MESSAGE_MAX)
            }));
        } catch (e) {
        }
        return log.length;
    }

    function probeGpu() {
        if (!navigator.gpu || typeof navigator.gpu.requestAdapter !== 'function' ||
            typeof nativeRequestDevice !== 'function') {
            return Promise.resolve('unsupported');
        }
        return new Promise((resolve) => {
            let done = false;
            let device = null;
            const finish = (result) => {
                if (done) return;
                done = true;
                clearTimeout(timer);
                if (device) {
                    try {
                        device.destroy();
                    } catch (e) {
                    }
                }
                resolve(result);
            };
            const timer = setTimeout(() => finish('timeout'), PROBE_TIMEOUT_MS);

            const exercise = (probeDevice) => {
                if (done) {
                    try {
                        if (probeDevice) probeDevice.destroy();
                    } catch (e) {
                    }
                    return undefined;
                }
                device = probeDevice;
                if (!device) return finish('device_failed');
                if (device.lost && typeof device.lost.then === 'function') {
                    device.lost.then(() => finish('device_lost'));
                }
                const usage = (typeof GPUBufferUsage !== 'undefined' && GPUBufferUsage.COPY_DST) ||
                    BUFFER_USAGE_COPY_DST;
                device.pushErrorScope('validation');
                const buffer = device.createBuffer({ size: 4, usage: usage });
                const encoder = device.createCommandEncoder();
                encoder.clearBuffer(buffer);
                device.queue.submit([encoder.finish()]);
                return Promise.all([device.popErrorScope(), device.queue.onSubmittedWorkDone()])
                    .then((results) => finish(results[0] ? 'device_failed' : 'recovered'));
            };

            setTimeout(() => {
                if (done) return;
                Promise.resolve()
                    .then(() => navigator.gpu.requestAdapter())
                    .then((adapter) => {
                        if (done) return undefined;
                        if (!adapter) return finish('no_adapter');
                        return Promise.resolve()
                            .then(() => nativeRequestDevice.call(adapter))
                            .then(exercise)
                            .then(undefined, () => finish('device_failed'));
                    }, () => finish('no_adapter'));
            }, PROBE_DELAY_MS);
        });
    }

    function announceLoss(loss, inStartupGrace, probe) {
        let settle = () => {};
        const outcome = new Promise((resolve) => {
            settle = resolve;
        });
        try {
            window.dispatchEvent(new CustomEvent('studio:gpu-device-lost', {
                detail: {
                    source: loss.source,
                    reason: loss.reason,
                    message: loss.message,
                    inStartupGrace: inStartupGrace,
                    adapter: loss.adapter,
                    probe: probe,
                    outcome: outcome
                }
            }));
        } catch (e) {
        }
        return settle;
    }

    const NOTICE_MODAL_STYLE = `
            position: fixed;
            top: 0;
            left: 0;
            width: 100%;
            height: 100%;
            background: rgba(0, 0, 0, 0.8);
            display: flex;
            align-items: center;
            justify-content: center;
            z-index: 999999;
            font-family: 'Inter', sans-serif;
        `;

    function showNotice(html) {
        noticeViews++;
        if (activeNotice) {
            activeNotice.overlay.style.cssText = NOTICE_MODAL_STYLE;
            activeNotice.message.innerHTML = html;
            return activeNotice;
        }

        const overlay = document.createElement('div');
        overlay.style.cssText = NOTICE_MODAL_STYLE;

        const message = document.createElement('div');
        message.style.cssText = `
            background: #1a1a1a;
            color: white;
            padding: 32px 48px;
            border-radius: 8px;
            text-align: center;
            max-width: 400px;
        `;
        message.innerHTML = html;

        overlay.appendChild(message);
        document.body.appendChild(overlay);
        activeNotice = { overlay, message };
        return activeNotice;
    }

    function releaseNotice(notice, html) {
        if (!notice) return;
        noticeViews++;
        if (notice.message) notice.message.innerHTML = html;
        if (!notice.overlay) return;
        notice.overlay.style.cssText = `
            position: fixed;
            top: 0;
            left: 0;
            width: 100%;
            display: flex;
            justify-content: center;
            padding-top: 16px;
            z-index: 999999;
            pointer-events: none;
            font-family: 'Inter', sans-serif;
        `;
    }

    function noticeButton(label, primary, onClick) {
        const button = document.createElement('button');
        button.textContent = label;
        button.style.cssText = `
            padding: 8px 16px;
            border-radius: 4px;
            border: 1px solid ${primary ? '#2e6bd4' : '#555'};
            background: ${primary ? '#2e6bd4' : 'transparent'};
            color: white;
            font: inherit;
            font-size: 14px;
            cursor: pointer;
        `;
        button.onclick = onClick;
        return button;
    }

    function addActions(notice, buttons) {
        if (!notice || !notice.message) return;
        const actions = document.createElement('div');
        actions.style.cssText = `
            display: flex;
            gap: 8px;
            justify-content: center;
            margin-top: 20px;
        `;
        for (const button of buttons) actions.appendChild(button);
        notice.message.appendChild(actions);
        notice.message.style.pointerEvents = 'auto';
    }

    function askEngineToSave(reason) {
        window.__studioCrashSaveState = undefined;
        if (!window.unityGPUCrashCallback) return false;
        try {
            window.unityGPUCrashCallback(reason, navigator.userAgent);
            return true;
        } catch (e) {
            console.error("Error calling Unity GPU crash callback:", e);
            return false;
        }
    }

    function waitForSave(engineIsListening) {
        if (!engineIsListening) return Promise.resolve(null);
        return new Promise((resolve) => {
            const deadline = Date.now() + SAVE_CONFIRM_TIMEOUT_MS;
            const poll = () => {
                const state = window.__studioCrashSaveState;
                if (state === SAVE_SAFE) return resolve(true);
                if (state === SAVE_UNSAFE || Date.now() >= deadline) {
                    console.error("CRITICAL GPU FAILURE: edits were not confirmed saved " +
                        "(state: " + (state || "no answer") + ")");
                    return resolve(false);
                }
                setTimeout(poll, SAVE_POLL_MS);
            };
            poll();
        });
    }

    function awaitSave(crash, engineIsListening) {
        waitForSave(engineIsListening).then((saved) => {
            if (saved === false) {
                showUnsaved(crash);
                return;
            }
            crash.probing.then(() => {
                crashInFlight = false;
                releaseNotice(crash.notice, noticeLost(crash, saved));
                addActions(crash.notice, [noticeButton("Reload", true, () => reloadWhenSaved(crash))]);
                crash.settle(crash.repeated
                    ? 'repeated_crash_notice'
                    : crash.probe === 'recovered' ? 'reload_offered' : 'restart_notice');
            });
        });
    }

    function showUnsaved(crash) {
        crashInFlight = false;
        releaseNotice(crash.notice, noticeUnsaved(crash));
        addActions(crash.notice, [
            noticeButton("Retry save", true, () => retrySave(crash)),
            noticeButton("Reload anyway", false, () => {
                if (window.confirm(RELOAD_ANYWAY_WARNING)) location.reload();
            })
        ]);
        crash.settle('unsaved_notice');
        if (crash.probe) return;
        const view = noticeViews;
        crash.probing.then(() => {
            if (noticeViews === view) showUnsaved(crash);
        });
    }

    function reloadWhenSaved(crash) {
        if (crashInFlight) return;
        if (!window.unityGPUCrashCallback) {
            location.reload();
            return;
        }
        crashInFlight = true;
        crash.notice = showNotice(noticeRetrying(crash));
        waitForSave(askEngineToSave(crash.reason)).then((saved) => {
            if (saved === false) {
                showUnsaved(crash);
                return;
            }
            location.reload();
        });
    }

    function retrySave(crash) {
        if (crashInFlight) return;
        crashInFlight = true;
        console.warn("[gpu-monitor] Retrying the save after a GPU loss");
        crash.notice = showNotice(noticeRetrying(crash));
        awaitSave(crash, askEngineToSave(crash.reason));
    }

    function describeLoss(loss) {
        if (loss.source === 'webgl_context') return "WebGL/Canvas Context Lost";
        if (loss.source === 'engine_report') {
            return `WebGPU Device Lost (${loss.reason}, reported by engine): ${loss.message || 'no message'}`;
        }
        return `WebGPU Device Lost (${loss.reason})`;
    }

    function showLoadingNotice(entry) {
        entry.noticeShown = true;
        releaseNotice(showNotice(''), noticeLostWhileLoading());
    }

    function takeLoss(loss) {
        const reason = describeLoss(loss);
        const isWebGpu = loss.source !== 'webgl_context';
        if (Date.now() - lastLossTakenAt < SAME_LOSS_WINDOW_MS) {
            if (isWebGpu && startupLoss && !startupLoss.noticeShown) {
                showLoadingNotice(startupLoss);
                recordLoss(loss, false);
            }
            console.info(`[gpu-monitor] Same GPU loss reported again; ignoring: ${reason}`);
            return;
        }

        if (Date.now() - startedAt < STARTUP_GRACE_MS) {
            lastLossTakenAt = Date.now();
            const settleEarly = announceLoss(loss, true, Promise.resolve('skipped'));
            const entry = { noticeShown: false };
            startupLoss = entry;
            console.warn(`[gpu-monitor] Early device loss (within ${STARTUP_GRACE_MS}ms grace window): ${reason}`);
            if (isWebGpu) {
                showLoadingNotice(entry);
                recordLoss(loss, false);
            }
            setTimeout(() => {
                if (startupLoss === entry) startupLoss = null;
                settleEarly(entry.noticeShown ? 'startup_notice' : 'startup_ignored');
            }, SAME_LOSS_WINDOW_MS);
            return;
        }

        if (crashInFlight) {
            console.warn(`[gpu-monitor] Already handling a GPU loss; ignoring: ${reason}`);
            return;
        }
        crashInFlight = true;
        lastLossTakenAt = Date.now();
        const repeated = recordLoss(loss, true) >= REPEATED_LOSSES;

        const crash = {
            loss: loss,
            reason: reason,
            repeated: repeated,
            notice: null,
            probe: null,
            probing: null,
            settle: () => {}
        };
        crash.probing = probeGpu().then((result) => {
            crash.probe = result;
            console.info(`[gpu-monitor] Recovery check after the GPU loss: ${result}`);
            return result;
        });
        crash.settle = announceLoss(loss, false, crash.probing);

        console.error(`CRITICAL GPU FAILURE: ${reason}; not reloading`);
        
        const sessionTracking = window.__unityStudioSession;
        if (sessionTracking && typeof sessionTracking.markCrashed === 'function') {
            sessionTracking.markCrashed('gpu-lost', reason);
        }

        const engineIsListening = askEngineToSave(reason);
        crash.notice = showNotice(noticeWaiting(engineIsListening) + noticeDetails(crash));
        awaitSave(crash, engineIsListening);
    }


    const ENGINE_ADAPTER_DEFAULTS = {
        powerPreference: 'high-performance',
        featureLevel: 'compatibility'
    };
    if (navigator.gpu && typeof navigator.gpu.requestAdapter === 'function' &&
        !navigator.gpu.requestAdapter.__studioAdapterDefaults) {
        const nativeRequestAdapter = navigator.gpu.requestAdapter.bind(navigator.gpu);
        const requestAdapterAsEngine = function(options) {
            return nativeRequestAdapter(Object.assign({}, ENGINE_ADAPTER_DEFAULTS, options || {}));
        };
        requestAdapterAsEngine.__studioAdapterDefaults = true;
        navigator.gpu.requestAdapter = requestAdapterAsEngine;
    }

    const TEXTURE_UPLOADS_PER_SUBMIT = 32;
    function batchTextureUploads(device) {
        const queue = device.queue;
        if (!queue || typeof queue.writeTexture !== 'function' || typeof queue.submit !== 'function') return;
        const writeTexture = queue.writeTexture;
        const submit = queue.submit;
        let pending = 0;
        queue.writeTexture = function() {
            const result = writeTexture.apply(this, arguments);
            if (++pending >= TEXTURE_UPLOADS_PER_SUBMIT) {
                pending = 0;
                submit.call(this, []);
            }
            return result;
        };
        queue.submit = function() {
            pending = 0;
            return submit.apply(this, arguments);
        };
    }

    const dispatchedErrorSets = new Set();

    if (navigator.gpu) {
        console.log("WebGPU available, installing hooks to monitor GPU process");
        const originalRequestDevice = GPUAdapter.prototype.requestDevice;
        nativeRequestDevice = originalRequestDevice;
        GPUAdapter.prototype.requestDevice = async function(descriptor) {
            const device = await originalRequestDevice.call(this, descriptor);
            const deviceAdapter = describeAdapter(this);
            adapterInfo = deviceAdapter;
            window.__studioGpuDevice = device;
            batchTextureUploads(device);
            let uncapturedErrorReported = false;
            const dispatchedErrorMessages = new Set();
            dispatchedErrorSets.add(dispatchedErrorMessages);
            device.addEventListener('uncapturederror', (event) => {
                const message = (event.error && event.error.message) || 'unknown';
                if (dispatchedErrorMessages.has(message) || dispatchedErrorMessages.size >= 64) return;
                dispatchedErrorMessages.add(message);
                if (!uncapturedErrorReported) {
                    uncapturedErrorReported = true;
                    console.error('[gpu-monitor] Uncaptured WebGPU error (reporting first only): ' + message);
                }
                try {
                    window.dispatchEvent(new CustomEvent('studio:webgpu-error', { detail: { message: message } }));
                } catch (e) {
                }
            });
            device.lost.then((info) => {
                if (info.reason === 'unknown') {
                    takeLoss({
                        source: 'webgpu_device',
                        reason: info.reason,
                        message: info.message || '',
                        adapter: deviceAdapter
                    });
                } else {
                    console.info(`[gpu-monitor] WebGPU device lost (reason: ${info.reason || 'n/a'}); not treating as a crash.`);
                }
            });
            return device;
        };
    }

    window.__studioGpuMonitor = {
        forgetErrors: function(fragment) {
            if (typeof fragment !== 'string' || fragment.length === 0) return 0;
            let forgotten = 0;
            dispatchedErrorSets.forEach((messages) => {
                messages.forEach((m) => {
                    if (m.indexOf(fragment) >= 0) {
                        messages.delete(m);
                        forgotten++;
                    }
                });
            });
            return forgotten;
        },
        get browser() {
            return detectBrowser();
        },
        reportDeviceLost: function(reason, message) {
            if (reason === 'unknown') {
                takeLoss({
                    source: 'engine_report',
                    reason: reason,
                    message: message || '',
                    adapter: adapterInfo
                });
            } else {
                console.info(`[gpu-monitor] Engine reported WebGPU device lost (reason: ${reason || 'n/a'}); not treating as a crash.`);
            }
        }
    };

    const originalGetContext = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function(type, options) {
        const ctx = originalGetContext.call(this, type, options);
        if (ctx && ctx.canvas) {
            ctx.canvas.addEventListener('webglcontextlost', (e) => {
                if (e.target && e.target.dataset && e.target.dataset.gpuMonitorIgnore !== undefined) {
                    console.info("[gpu-monitor] Ignoring context loss on opted-out canvas");
                    return;
                }
                e.preventDefault();
                takeLoss({
                    source: 'webgl_context',
                    reason: 'context_lost',
                    message: (e && e.statusMessage) || '',
                    adapter: adapterInfo
                });
            }, false);
        }
        return ctx;
    };
})();
