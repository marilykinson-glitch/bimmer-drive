'use strict';
/**
 * oem-bridge.js - Native BMW MGU OEM Speed Limit (0xb51d) & Camera Alert (0xfb35) Injector.
 *
 * Feeds BMW's factory cluster (`DKOMBI4`) and HUD directly over SOME/IP without a fullscreen
 * `panel` (`0x203`) overlay layer, preserving right-dial TPMS and keeping HUD unlocked:
 *   1. `de.bmw.infotainment.navigation.ADAS` (`0xb51d`) -> SignalGateway -> KAFAS4 -> DKOMBI4 + HUD
 *      (fields: `currentSegmentNavGraph2`, `speedLimitProfileNavGraph2`, `navGraph`).
 *   2. `de.bmw.infotainment.navigation.projectedmodeguiding.ProjectedModeGuiding` (`0xfb35`) ->
 *      injects `speedCamera` Events-on-Route for VietMap camera & red-light alerts while respecting
 *      any active BMW / CarPlay / Android Auto guidance session.
 *
 * Node 8.16 (ES2017) compatible, zero external dependencies.
 */
const fs = require('fs');
const path = require('path');
const oemIcons = require('./oem-icons');

const SLI_REFRESH_MS = 1000;
const SLI_FILE_REFRESH_MS = 1500;
const ALERT_REFRESH_MS = 800;
const COUNTRY_REFRESH_MS = 1000;
const INIT_RETRY_MS = 30000;
const CLEAR_RETRY_MS = 300;
const HOOK_CHECK_MS = 400;
const SEG_REFRESH_MS = 1200;
const HOOK_STABLE_MS = 60000;
const HOOK_CARRY_MS = 5000;
const ADD_UPDATE_DELAY_MS = 150;

const COUNTRY_CODES = {
    de: 0x4445,
    us: 0x5553,
};

function hexLE32(n) {
    const b = Buffer.alloc(4);
    b.writeUInt32LE((Number(n) || 0) >>> 0, 0);
    return b.toString('hex');
}

function makeNavIconId(group, index) {
    return 'ABXX000000000000000018000000' + hexLE32(index) + hexLE32(group) + '00000000000000000000000000000000';
}

const NAV_ICON_IDS = {
    enforce: makeNavIconId(4, 194),
    trafficLight: makeNavIconId(4, 181),
    school: makeNavIconId(4, 190),
    roadwork: makeNavIconId(4, 171),
    noEntry: makeNavIconId(4, 168),
    bump: makeNavIconId(4, 160),
    warning: makeNavIconId(4, 191),
};

const ALERT_KIND_ICON = {
    penalty: NAV_ICON_IDS.enforce,
    camera: NAV_ICON_IDS.enforce,
    speed_cam: NAV_ICON_IDS.enforce,
    mobile_cam: NAV_ICON_IDS.enforce,
    avg_speed: NAV_ICON_IDS.enforce,
    speed: NAV_ICON_IDS.enforce,
    traffic: NAV_ICON_IDS.enforce,
    checkpoint: NAV_ICON_IDS.enforce,
    ai: NAV_ICON_IDS.enforce,
    redlight: NAV_ICON_IDS.trafficLight,
    traffic_light: NAV_ICON_IDS.trafficLight,
    tl_red: NAV_ICON_IDS.trafficLight,
    tl_yellow: NAV_ICON_IDS.trafficLight,
    tl_green: NAV_ICON_IDS.trafficLight,
    tl_red_yellow: NAV_ICON_IDS.trafficLight,
    residential: NAV_ICON_IDS.school,
    residential_out: NAV_ICON_IDS.school,
    school: NAV_ICON_IDS.school,
    res_in: NAV_ICON_IDS.school,
    res_out: NAV_ICON_IDS.school,
    roadwork: NAV_ICON_IDS.roadwork,
    toll: NAV_ICON_IDS.roadwork,
    toll_etc: NAV_ICON_IDS.roadwork,
    no_overtake: NAV_ICON_IDS.noEntry,
    no_overtake_out: NAV_ICON_IDS.noEntry,
    restricted: NAV_ICON_IDS.noEntry,
    no_turn: NAV_ICON_IDS.noEntry,
    no_pass_in: NAV_ICON_IDS.noEntry,
    no_pass_out: NAV_ICON_IDS.noEntry,
    no_park_stop: NAV_ICON_IDS.noEntry,
    no_park_odd: NAV_ICON_IDS.noEntry,
    no_park_even: NAV_ICON_IDS.noEntry,
    no_park: NAV_ICON_IDS.noEntry,
    no_entry: NAV_ICON_IDS.noEntry,
    no_entry_no_left: NAV_ICON_IDS.noEntry,
    no_entry_no_right: NAV_ICON_IDS.noEntry,
    no_left: NAV_ICON_IDS.noEntry,
    no_left_no_right: NAV_ICON_IDS.noEntry,
    no_left_uturn: NAV_ICON_IDS.noEntry,
    no_right: NAV_ICON_IDS.noEntry,
    no_right_uturn: NAV_ICON_IDS.noEntry,
    no_uturn_left: NAV_ICON_IDS.noEntry,
    no_uturn_right: NAV_ICON_IDS.noEntry,
    bump: NAV_ICON_IDS.bump,
    railway: NAV_ICON_IDS.bump,
    crossing: NAV_ICON_IDS.bump,
};

function resolveAlertIconId(kind) {
    const k = typeof kind === 'string' ? kind.trim().toLowerCase() : '';
    return (k && ALERT_KIND_ICON[k]) || NAV_ICON_IDS.warning;
}

function enumKeyByValue(db, typeName, numVal) {
    const types = (db && db.datatypes) || {};
    const dt = types[typeName];
    const items = dt && dt.items;
    if (!items || typeof items !== 'object') return numVal;
    const keys = Object.keys(items);
    for (let i = 0; i < keys.length; i++) {
        const k = keys[i];
        const raw = items[k];
        const v = (raw && typeof raw === 'object') ? raw.value : raw;
        if (Number(v) === numVal) return k;
    }
    return keys.length ? keys[0] : numVal;
}

function resolveSysInfoEnums(catalogPath) {
    const defaults = { protocol: 5, hw: 3, hwMfg: 3, map: 0, mapMfg: 0 };
    if (!catalogPath) return defaults;
    try {
        const db = JSON.parse(fs.readFileSync(catalogPath, 'utf8'));
        const pfx = 'de.bmw.infotainmenttypes.InfotainmentTypes.';
        return {
            protocol: enumKeyByValue(db, pfx + 'StatusVersionProtokolNavigation', 5),
            hw: enumKeyByValue(db, pfx + 'StatusVersionHardwareNavigation', 3),
            hwMfg: enumKeyByValue(db, pfx + 'StatusVersionHardwareNavigationManufacturer', 3),
            map: enumKeyByValue(db, pfx + 'StatusVersionMapNavigation', 0),
            mapMfg: enumKeyByValue(db, pfx + 'StatusVersionMapNavigationManufacturer', 0),
        };
    } catch (e) {
        return defaults;
    }
}

function buildSysInfoPayload(countryKey, uptimeSec, enums) {
    let code = null;
    if (typeof countryKey === 'string') {
        const k = countryKey.trim().toLowerCase();
        if (Object.prototype.hasOwnProperty.call(COUNTRY_CODES, k)) code = COUNTRY_CODES[k];
    } else if (Number.isInteger(countryKey) && countryKey > 0 && countryKey <= 0xFFFF) {
        code = countryKey;
    }
    if (!code) return null;
    const e = enums || { protocol: 5, hw: 3, hwMfg: 3, map: 0, mapMfg: 0 };
    return {
        statusOperatingTimeNavigation: Math.max(1, Math.round(Number(uptimeSec) || 1)),
        statusVersionProtokolNavigation: e.protocol,
        statusVersionHardwareNavigation: e.hw,
        statusVersionHardwareNavigationManufacturer: e.hwMfg,
        statusVersionMapNavigation: e.map,
        statusVersionMapNavigationManufacturer: e.mapMfg,
        statusCountryCodingNavigation: code,
    };
}

function roundLimit5(kmh) {
    const n = Number(kmh);
    if (!Number.isFinite(n) || n < 5) return 0;
    return Math.max(10, Math.min(140, Math.round(n / 5) * 5));
}

function encodeLimitEnum(kmh) {
    const v = roundLimit5(kmh);
    return v ? '_' + v : 'DATEN_NICHT_VERFUEGBAR';
}

function encodeProfileEnum(kmh) {
    const v = roundLimit5(kmh);
    return v ? '_' + v : 'SIGNAL_NICHT_VERFUEGBAR';
}

function buildAdasPayloads(limitKmh, nextKmh, nextDistM, seq, fixedIdx) {
    const s = Math.max(0, Math.round(Number(seq) || 0));
    const idx = (fixedIdx !== undefined && fixedIdx !== null)
        ? Math.max(1, Math.min(253, Math.round(Number(fixedIdx)) || 1))
        : ((s % 250) + 1);
    const cnt = (s % 14) + 1;
    const hasCur = roundLimit5(limitKmh) > 0;
    const hasNext = roundLimit5(nextKmh) > 0;
    const len1 = hasCur ? Math.max(50, Math.min(65000, Math.round(Number(nextDistM) || 500))) : 0;

    return {
        currentSegmentNavGraph2: {
            indexPresentSegmentNavGraph2: idx,
            directionChangeAngleSegmentNavGraph2: 0,
            radiusPresentSegmentNavGraph2: 0,
            quantityLanesNavGraph2: '_2_SPUREN',
            typeStreetNavGraph2: 'BUNDESSTRASSE',
            lengthSegmentNavGraph2: 100,
            propertyMapNavGraph2: 0,
            limitSpeedNavGraph2: encodeLimitEnum(limitKmh),
        },
        speedLimitProfileNavGraph2: {
            limitSpeed1NavGraph2: encodeProfileEnum(limitKmh),
            limitSpeed1LengthNavGraph2: len1,
            limitSpeed2NavGraph2: hasNext ? encodeProfileEnum(nextKmh) : 'SIGNAL_NICHT_VERFUEGBAR',
            limitSpeed2LengthNavGraph2: hasNext ? 500 : 0,
            limitSpeed3NavGraph2: 'SIGNAL_NICHT_VERFUEGBAR',
            limitSpeed3LengthNavGraph2: 0,
            counterNavGraph2SpeedLimitProfile: cnt,
        },
        navGraph: {
            indexSegmentNavGraph: idx,
            indexFatherSegmentNavGraph: 0,
            gradientNavGraph: 0,
            limitSpeedNavGraph: encodeLimitEnum(limitKmh),
            radiusSegmentNavGraph: 0,
            lengthSegmentNavGraph: 100,
            quantityLanesNavGraph: '_2_SPUREN',
            typeStreetNavGraph: 'BUNDESSTRASSE',
            auxiliaryInformationSegmentNavGraph: 0,
        },
    };
}

function selectGuidingStep(distM) {
    const d = Number(distM) || 0;
    if (d <= 150) return 'GS31';
    if (d <= 400) return 'GS2';
    return 'GS1';
}

function roundEorDistance(distM) {
    const d = Math.max(10, Math.min(30000, Math.round(Number(distM) || 300)));
    if (d < 1000) return Math.max(10, Math.round(d / 10) * 10);
    return Math.min(30000, Math.round(d / 50) * 50);
}

function buildSpeedCameraEor(uid, alert, speedKmh, opts) {
    const distM = Math.max(10, Math.min(30000, Math.round(Number(alert && alert.dist) || 300)));
    const shownDistM = roundEorDistance(distM);
    const defaultText = (alert && alert.kind === 'warning') ? 'Cảnh báo phía trước' : 'Camera phía trước';
    const baseText = (alert && alert.label) ? String(alert.label) : defaultText;
    let text = baseText;
    if (alert && alert.speed) {
        const spd = String(alert.speed).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        if (new RegExp('(?:^|\\s)' + spd + '\\s*km/h$', 'i').test(baseText)) {
            text = baseText;
        } else if (new RegExp('(?:^|\\s)' + spd + '$', 'i').test(baseText)) {
            text = baseText + ' km/h';
        } else {
            text = baseText + ' ' + alert.speed + ' km/h';
        }
    }
    const mps = Math.max(5, Number.isFinite(Number(speedKmh)) && Number(speedKmh) > 0 ? Number(speedKmh) / 3.6 : 50 / 3.6);
    const idStr = String(uid);
    const useCustom = !!(opts && opts.customIcons) && !(alert && alert.kind === 'warning');
    const iconId = useCustom
        ? ('BMDRV_' + oemIcons.canonicalIconName(alert && alert.kind))
        : resolveAlertIconId(alert && alert.kind);

    return {
        eors: [{
            speedCamera: {
                uid: idStr,
                distanceToDestination: distM,
                unreliable: false,
                sourceId: { simpleId: { id: idStr } },
                formattedDistance: { distance: String(shownDistM), unit: 'METER', rawDistance: distM },
                description: { elements: [{ text: text }] },
                travelTime: Math.max(1, Math.round(distM / mps)),
                travelTimeDelay: 0,
                trafficSegmentsInfo: { overview: [], segments: [] },
                guidingStep: 'GS0',
                speedLimitAssistInfo: { nil: 'NO_VALUE' },
                combinedManeuverType: 'SINGLE',
                maneuverRestriction: 'NONE',
                speedCameraInfo: {
                    cameraIcon: { valid: true, id: iconId, url: '', cache: false, variant: 'NOT_USED' },
                    endCameraIcon: { valid: false, id: '', url: '', cache: false, variant: 'NOT_USED' },
                },
            },
        }],
    };
}

function writeAtomic(filePath, text) {
    const dir = path.dirname(filePath);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { mode: 0o755 });
    const tmp = filePath + '.tmp.' + process.pid;
    fs.writeFileSync(tmp, text, { mode: 0o644 });
    fs.renameSync(tmp, filePath);
}

function removeFile(filePath) {
    try { fs.unlinkSync(filePath); } catch (e) {}
}

function isGuidanceActiveValue(v) {
    if (!v) return false;
    if (typeof v === 'string') return /^ACTIVE$/i.test(v);
    if (typeof v === 'object') {
        return isGuidanceActiveValue(v.guidanceState) || isGuidanceActiveValue(v.state) || isGuidanceActiveValue(v.value);
    }
    return false;
}

function pidAlive(pid) {
    try { return fs.existsSync('/proc/' + pid); } catch (e) { return false; }
}

function pidHasLib(pid, libName) {
    if (!libName) return false;
    try {
        return fs.readFileSync('/proc/' + pid + '/maps', 'utf8').indexOf(libName) >= 0;
    } catch (e) {
        return false;
    }
}

/**
 * Watches one LD_PRELOAD hook (libbimmer-sli.so in HBAdasMgu, libbimmer-icon.so in navcontroller).
 *
 *   requested  the boot guard armed it this boot (its env file is there)
 *   loaded     the hook itself says so: its marker file names a living process (and if env file
 *              is missing, e.g. across an in-place upgrade, `/proc/<pid>/maps` still has `libName`)
 *   carrying   the hook's counter moved within the last few seconds (it is patching messages)
 *   confirmed  that same process kept the hook loaded for stableMs while requested: only then is
 *              the boot guard's counter reset. Seeing the service the hooked process talks to proves
 *              nothing about the hooked process, and a boot that ran without the hook must never confirm it.
 *   disabled   the boot guard switched this build of the hook off
 */
function createHookMonitor(opts) {
    const o = opts || {};
    const alive = o.alive || pidAlive;
    const libName = o.libName || null;
    const hasLib = o.hasLib || pidHasLib;
    const stableMs = o.stableMs !== undefined ? o.stableMs : HOOK_STABLE_MS;
    const checkMs = o.checkMs !== undefined ? o.checkMs : HOOK_CHECK_MS;
    const carryMs = o.carryMs !== undefined ? o.carryMs : HOOK_CARRY_MS;
    const st = { requested: false, loaded: false, carrying: false, confirmed: false, disabled: false, pid: null, count: null, seg: null };
    let lastCheck = null, sincePid = null, sinceAt = 0, countAt = null;

    function confirm() {
        st.confirmed = true;
        if (!o.stateFile) return;
        try {
            if (fs.existsSync(o.stateFile) && String(fs.readFileSync(o.stateFile, 'utf8')).trim() !== '0') {
                writeAtomic(o.stateFile, '0\n');
            }
        } catch (e) {}
    }

    function poll(now) {
        const t = now || Date.now();
        if (lastCheck !== null && t - lastCheck < checkMs && t >= lastCheck) return st;
        lastCheck = t;
        let pid = null, count = null, seg = null;
        try {
            st.requested = !!o.envFile && fs.existsSync(o.envFile);
            st.disabled = !!o.disabledFile && fs.existsSync(o.disabledFile);
            if (o.markerFile && (st.requested || libName)) {
                const raw = fs.readFileSync(o.markerFile, 'utf8');
                const m = /^pid=(\d+) n=(\d+)/.exec(raw);
                if (m && Number(m[1]) > 1) {
                    const p = Number(m[1]);
                    if (st.requested ? alive(p) : hasLib(p, libName)) {
                        pid = p;
                        count = Number(m[2]);
                        const sm = /\bseg=(\d+)/.exec(raw);
                        if (sm) {
                            const sv = Number(sm[1]);
                            if (sv >= 1 && sv <= 253) seg = sv;
                        }
                    }
                }
            }
        } catch (e) { pid = null; count = null; seg = null; }

        if (pid === null) {
            sincePid = null;
            countAt = null;
        } else if (pid !== sincePid) {
            sincePid = pid;
            sinceAt = t;
            countAt = null;
        } else {
            if (count !== st.count) countAt = t;
            if (st.requested && !st.confirmed && t - sinceAt >= stableMs) confirm();
        }
        st.pid = pid;
        st.count = count;
        st.seg = seg;
        st.loaded = pid !== null;
        st.carrying = st.loaded && countAt !== null && t - countAt < carryMs;
        return st;
    }

    return { poll, status: () => Object.assign({}, st) };
}

function createOemBridge(opts) {
    const o = opts || {};
    const hub = o.someipHub;
    const log = o.log || (() => {});
    const sliFile = o.sliFile || path.join(o.run || '/run/bimmer-drive', 'sli');
    const iconsDir = o.iconsDir || path.join(o.run || '/run/bimmer-drive', 'icons');
    const stateDir = o.state || '/var/opt/bimmer-drive';
    const addUpdateDelayMs = o.addUpdateDelayMs !== undefined
        ? Math.max(0, Number(o.addUpdateDelayMs) || 0) : ADD_UPDATE_DELAY_MS;
    const iconHook = o.iconHook || createHookMonitor({
        envFile: o.navEnvFile || '/run/bimmer-drive-nav.env',
        markerFile: o.iconMarker || '/tmp/bimmer-icon.hook',
        stateFile: path.join(stateDir, 'nav-guard.state'),
        disabledFile: path.join(stateDir, 'nav-guard.disabled'),
        libName: o.iconLibName !== undefined ? o.iconLibName : 'libbimmer-icon.so',
    });
    const sliHook = o.sliHook || createHookMonitor({
        envFile: o.adasEnvFile || '/run/bimmer-drive-adas.env',
        markerFile: o.sliMarker || '/tmp/bimmer-sli.hook',
        stateFile: path.join(stateDir, 'adas-guard.state'),
        disabledFile: path.join(stateDir, 'adas-guard.disabled'),
        libName: o.sliLibName !== undefined ? o.sliLibName : 'libbimmer-sli.so',
    });
    /* BMDRV_ icon ids only while navcontroller really has the hook loaded: with the env file alone
       (library refused by the loader, navcontroller restarted stock) the alert would have no icon. */
    function isCustomIconsActive(now) {
        if (o.customIcons !== undefined) return !!o.customIcons;
        return iconHook.poll(now || Date.now()).loaded;
    }

    const st = {
        active: false,
        adasReady: false,
        adasUp: false,
        adasError: null,
        sliLimit: null,
        sliNext: null,
        sliPushes: 0,
        pmgReady: false,
        pmgUp: false,
        pmgError: null,
        alertKind: null,
        alertDist: null,
        alertPushes: 0,
        extGuiding: false,
        customIcons: isCustomIconsActive(Date.now()),
        road: null,
        country: null,
        countryCode: null,
        countryPushes: 0,
        countryError: null,
        sliCarried: false,
        chimeCount: 0,
        hooks: null,
    };

    const catalogPath = o.catalog || '/etc/oap/someip/someip-interfaces.json';
    let sysEnums = null;
    function getSysEnums() {
        if (!sysEnums) sysEnums = resolveSysInfoEnums(catalogPath);
        return sysEnums;
    }

    let initStarted = false;
    let initInFlight = false;
    let initRetryAfter = 0;
    let stopped = false;

    let adasPx = null;
    let pmgPx = null;
    let guidPx = null;
    let gongPx = null;
    let gongInitStarted = false;
    let lastChimeSeq = 0;
    let gongHandleSeq = 0;

    let seq = 0;
    let sliBusy = false;
    let sliSentLimit = null;
    let sliSentNext = null;
    let lastCarriedLimit = null;
    let lastSegRefreshAt = 0;
    let lastSliAt = 0;
    let sliFileKey = '';
    let lastSliFileAt = 0;

    let countryBusy = false;
    let countrySent = null;
    let lastCountryAt = 0;

    let pmgBusy = false;
    let uidSeq = 0;
    let activeUid = null;
    let activeAlertSig = '';
    let activeAlertDist = 0;
    let activeAlertShownDist = 0;
    let lastAlertAt = 0;
    let ownGuidanceActive = false;
    let coreIconsReady = false;
    let liveGuidanceRoad = null;
    let pushedRoadSig = '';
    let lastFallbackRoadText = '';

    function extractRoadText(desc) {
        if (!desc || !Array.isArray(desc.elements)) return null;
        const parts = [];
        for (let i = 0; i < desc.elements.length; i++) {
            const el = desc.elements[i];
            if (el && typeof el.text === 'string' && el.text.trim()) parts.push(el.text.trim());
        }
        return parts.length ? parts.join(' ').slice(0, 64) : null;
    }

    function resolveRoadDesc(fallbackName) {
        const liveText = extractRoadText(liveGuidanceRoad);
        if (liveText && (!lastFallbackRoadText || liveText !== lastFallbackRoadText)) return liveGuidanceRoad;
        if (typeof fallbackName === 'string' && fallbackName.trim()) {
            return { elements: [{ text: fallbackName.trim().slice(0, 64) }] };
        }
        return null;
    }

    function syncPmgRoad(desc, isFallback) {
        if (!pmgPx || !st.pmgUp || !ownGuidanceActive || !desc) return;
        const sig = JSON.stringify(desc);
        if (sig === pushedRoadSig) return;
        pushedRoadSig = sig;
        if (isFallback) lastFallbackRoadText = extractRoadText(desc) || '';
        hub.nativeTick(() => pmgPx.setValue('currentRoad', desc)).catch(() => { pushedRoadSig = ''; });
    }

    function buildProxy(key, customEntry, pickInst) {
        return hub.generateTarget(key, customEntry).then((cfg) => {
            const binding = hub.getBinding();
            const insts = Object.keys((cfg && cfg.instances) || { 1: 1 });
            const inst = pickInst ? pickInst(insts) : (insts[0] || '1');
            return hub.nativeTick(() => binding.buildProxy(cfg, String(inst)).then((p) => p.init().then(() => p)));
        });
    }

    function initProxies(now) {
        if (stopped || !hub || initInFlight || (initStarted && now < initRetryAfter)) return;
        initInFlight = true;
        initStarted = true;
        initRetryAfter = now + INIT_RETRY_MS;

        const jobs = [];

        if (!adasPx) {
            jobs.push(buildProxy('oem_adas', {
                iface: 'de.bmw.infotainment.navigation.ADAS',
                instances: '*',
                attributes: {
                    currentSegmentNavGraph2: 'w',
                    speedLimitProfileNavGraph2: 'w',
                    navGraph: 'w',
                    navigationSystemInformation: 'w',
                },
            }, (insts) => (insts.indexOf('1') >= 0 ? '1' : insts[0])).then((p) => {
                adasPx = p;
                st.adasReady = true;
                st.adasError = null;
                try { st.adasUp = !!p.isAvailable(); } catch (e) { st.adasUp = false; }
                try {
                    p.subscribeToAvailability((a) => {
                        if (st.adasUp !== !!a) log('oem: ADAS 0xb51d ' + (a ? 'available' : 'not available'));
                        st.adasUp = !!a;
                    });
                } catch (e) {}
                log('oem: ADAS 0xb51d proxy ready (up=' + st.adasUp + ')');
            }).catch((e) => {
                st.adasError = String((e && e.message) || e).slice(0, 140);
                log('oem: ADAS 0xb51d init: ' + st.adasError);
            }));
        }

        if (!pmgPx) {
            jobs.push(buildProxy('oem_pmg', {
                iface: 'de.bmw.infotainment.navigation.projectedmodeguiding.ProjectedModeGuiding',
                instances: '*',
                attributes: { currentRoad: 'w' },
                methods: ['setGuidanceState', 'addEventsOnRoute', 'updateEventsOnRoute', 'passEventOnRoute'],
            }, (insts) => (insts.indexOf('Main_Instance') >= 0 ? 'Main_Instance' : insts[0])).then((p) => {
                pmgPx = p;
                st.pmgReady = true;
                st.pmgError = null;
                try { st.pmgUp = !!p.isAvailable(); } catch (e) { st.pmgUp = false; }
                try {
                    p.subscribeToAvailability((a) => {
                        if (st.pmgUp !== !!a) log('oem: ProjectedModeGuiding 0xfb35 ' + (a ? 'available' : 'not available'));
                        st.pmgUp = !!a;
                        if (!a) pushedRoadSig = '';
                    });
                } catch (e) {}
                log('oem: ProjectedModeGuiding 0xfb35 proxy ready (up=' + st.pmgUp + ')');
                if (isCustomIconsActive(Date.now())) {
                    st.customIcons = true;
                    try { oemIcons.ensureCoreIcons(iconsDir); } catch (e) {}
                }
            }).catch((e) => {
                st.pmgError = String((e && e.message) || e).slice(0, 140);
                log('oem: ProjectedModeGuiding 0xfb35 init: ' + st.pmgError);
            }));
        }

        if (!guidPx) {
            jobs.push(buildProxy('oem_guid', {
                iface: 'de.bmw.infotainment.navigation.guiding.Guidance',
                instances: '*',
                attributes: { guidanceState: 'rs', currentRoad: 'rs' },
            }, (insts) => (insts.indexOf('Main_Instance') >= 0 ? 'Main_Instance' : insts[0])).then((p) => {
                guidPx = p;
                const onStateVal = (v) => {
                    if (!ownGuidanceActive) st.extGuiding = isGuidanceActiveValue(v);
                };
                const onRoadVal = (v) => {
                    const txt = extractRoadText(v);
                    if (ownGuidanceActive && lastFallbackRoadText && txt === lastFallbackRoadText) return;
                    if (txt && txt !== lastFallbackRoadText) lastFallbackRoadText = '';
                    liveGuidanceRoad = txt ? v : null;
                    if (ownGuidanceActive && liveGuidanceRoad) syncPmgRoad(liveGuidanceRoad, false);
                };
                try { hub.nativeTick(() => p.subscribe({ name: 'guidanceState', onReceive: onStateVal })).catch(() => {}); } catch (e) {}
                try { hub.nativeTick(() => p.getValue('guidanceState', 2000)).then(onStateVal, () => {}); } catch (e) {}
                try { hub.nativeTick(() => p.subscribe({ name: 'currentRoad', onReceive: onRoadVal })).catch(() => {}); } catch (e) {}
                try { hub.nativeTick(() => p.getValue('currentRoad', 2000)).then(onRoadVal, () => {}); } catch (e) {}
            }).catch(() => { /* optional external-guidance & street-name observer */ }));
        }

        Promise.all(jobs).then(() => { initInFlight = false; }, () => { initInFlight = false; });
    }

    function initGongProxy() {
        if (stopped || !hub || gongPx || gongInitStarted) return Promise.resolve(null);
        gongInitStarted = true;
        return buildProxy('oem_gong', {
            iface: 'de.bmw.infotainment.gp.gongplayer.IGPCommand',
            instances: '*',
            methods: ['requestGong'],
        }, (insts) => (insts.indexOf('1') >= 0 ? '1' : insts[0])).then((p) => {
            gongPx = p;
            log('oem: GongPlayer IGPCommand proxy ready');
            return p;
        }).catch(() => {
            gongInitStarted = false;
            return null;
        });
    }

    function playGreenChime() {
        const send = (p) => {
            if (!p || stopped) return;
            const handle = (gongHandleSeq++ % 16) + 1;
            const namedArgs = {
                location: 0,
                identifier: 77,
                handle: handle,
                duration: 'SINGLE',
                type: 'SAMPLE_GONG',
                distance: 0,
                angle: 0,
            };
            const numArgs = {
                location: 0,
                identifier: 77,
                handle: handle,
                duration: 0,
                type: 16,
                distance: 0,
                angle: 0,
            };
            hub.nativeTick(() => p.callMethod('requestGong', namedArgs))
                .catch(() => hub.nativeTick(() => p.callMethod('requestGong', numArgs)))
                .then(() => {
                    st.chimeCount++;
                    log('oem: green-light drive-off chime played');
                }, () => {});
        };
        if (gongPx) send(gongPx);
        else initGongProxy().then(send);
    }

    function pushAdas(limitKmh, nextKmh, nextDistM, now) {
        if (!adasPx || !st.adasUp || sliBusy) return;
        sliBusy = true;
        const payload = buildAdasPayloads(limitKmh, nextKmh, nextDistM, ++seq, 1);
        const normLimit = roundLimit5(limitKmh) || null;
        const normNext = roundLimit5(nextKmh) || null;
        hub.nativeTick(() => Promise.all([
            adasPx.setValue('currentSegmentNavGraph2', payload.currentSegmentNavGraph2),
            adasPx.setValue('speedLimitProfileNavGraph2', payload.speedLimitProfileNavGraph2),
            adasPx.setValue('navGraph', payload.navGraph),
        ])).then(() => {
            sliBusy = false;
            sliSentLimit = normLimit;
            sliSentNext = normNext;
            lastSliAt = now;
            st.sliLimit = normLimit;
            st.sliNext = normNext;
            st.sliPushes++;
            st.adasError = null;
        }, (e) => {
            sliBusy = false;
            lastSliAt = now;
            st.adasError = String((e && e.message) || e).slice(0, 140);
        });
    }

    function pushActiveSegment(limitKmh, nextKmh, nextDistM, segIdx, now) {
        if (!adasPx || !st.adasUp || sliBusy) return;
        const baseSeg = Math.max(1, Math.min(253, Math.round(Number(segIdx)) || 1));
        const seg2 = (baseSeg % 253) + 1;
        const seg3 = (seg2 % 253) + 1;
        sliBusy = true;
        lastSegRefreshAt = now;
        const p1 = buildAdasPayloads(limitKmh, nextKmh, nextDistM, ++seq, baseSeg);
        const p2 = buildAdasPayloads(limitKmh, nextKmh, nextDistM, ++seq, seg2);
        const p3 = buildAdasPayloads(limitKmh, nextKmh, nextDistM, ++seq, seg3);
        p2.navGraph.indexFatherSegmentNavGraph = baseSeg;
        p3.navGraph.indexFatherSegmentNavGraph = seg2;
        hub.nativeTick(() => Promise.all([
            adasPx.setValue('currentSegmentNavGraph2', p1.currentSegmentNavGraph2),
            adasPx.setValue('speedLimitProfileNavGraph2', p1.speedLimitProfileNavGraph2),
            adasPx.setValue('navGraph', p1.navGraph),
            adasPx.setValue('navGraph', p2.navGraph),
            adasPx.setValue('navGraph', p3.navGraph),
        ])).then(() => {
            sliBusy = false;
            st.sliPushes++;
            st.adasError = null;
        }, (e) => {
            sliBusy = false;
            st.adasError = String((e && e.message) || e).slice(0, 140);
        });
    }

    /* Withdraws our limit from 0xb51d. sliSentLimit only becomes null once the unit took the
       sentinel, so a clear that could not go out (proxy busy or down, call rejected) is tried again. */
    function clearAdas(now) {
        st.sliLimit = null;
        st.sliNext = null;
        if (sliSentLimit === null || sliBusy || now - lastSliAt < CLEAR_RETRY_MS) return;
        pushAdas(null, null, 0, now);
    }

    function prepareCustomIcon(kind, now) {
        if (kind === 'warning') return false;
        const custom = isCustomIconsActive(now);
        st.customIcons = custom;
        if (!custom) return false;
        try {
            oemIcons.ensureIconFile(iconsDir, kind);
            return true;
        } catch (e) {
            return false;
        }
    }

    function sendAddAlert(uid, alert, speedKmh, extBusy, sig, distM, now, roadDesc) {
        pmgBusy = true;
        const useCustom = prepareCustomIcon(alert && alert.kind, now);
        const eor = buildSpeedCameraEor(uid, alert, speedKmh, { customIcons: useCustom });
        const step = () => {
            if (!extBusy && !ownGuidanceActive) {
                return hub.nativeTick(() => pmgPx.callMethod('setGuidanceState', {
                    guidanceState: 'ACTIVE',
                    guidingProvider: 'OTHER',
                })).then(() => {
                    ownGuidanceActive = true;
                    pushedRoadSig = '';
                    if (roadDesc) syncPmgRoad(roadDesc, roadDesc !== liveGuidanceRoad);
                });
            }
            return Promise.resolve();
        };
        const settle = () => (addUpdateDelayMs > 0 ? new Promise((r) => setTimeout(r, addUpdateDelayMs)) : Promise.resolve());
        step()
            .then(() => hub.nativeTick(() => pmgPx.callMethod('addEventsOnRoute', eor)))
            .then(settle)
            .then(() => (stopped ? null : hub.nativeTick(() => pmgPx.callMethod('updateEventsOnRoute', eor)).catch(() => {})))
            .then(() => {
                pmgBusy = false;
                activeUid = uid;
                activeAlertSig = sig;
                activeAlertDist = distM;
                activeAlertShownDist = roundEorDistance(distM);
                lastAlertAt = now;
                st.alertKind = alert.kind || 'camera';
                st.alertDist = distM;
                st.alertPushes++;
                st.pmgError = null;
            }, (e) => {
                pmgBusy = false;
                lastAlertAt = now;
                st.pmgError = String((e && e.message) || e).slice(0, 140);
            });
    }

    function sendUpdateAlert(uid, alert, speedKmh, extBusy, sig, distM, now) {
        pmgBusy = true;
        const useCustom = prepareCustomIcon(alert && alert.kind, now);
        const eor = buildSpeedCameraEor(uid, alert, speedKmh, { customIcons: useCustom });
        hub.nativeTick(() => pmgPx.callMethod('updateEventsOnRoute', eor)).then(() => {
            pmgBusy = false;
            activeAlertSig = sig;
            activeAlertDist = distM;
            activeAlertShownDist = roundEorDistance(distM);
            lastAlertAt = now;
            st.alertKind = alert.kind || 'camera';
            st.alertDist = distM;
            st.alertPushes++;
            st.pmgError = null;
        }, () => {
            /* Fall back to pass + add if updateEventsOnRoute is rejected for this event */
            hub.nativeTick(() => pmgPx.callMethod('passEventOnRoute', { eorId: uid }))
                .catch(() => {})
                .then(() => {
                    pmgBusy = false;
                    activeUid = null;
                    const nextUid = String(99000 + (++uidSeq % 900));
                    sendAddAlert(nextUid, alert, speedKmh, extBusy, sig, distM, now);
                });
        });
    }

    function sendClearAlert(releaseGuidance) {
        if (!pmgPx || !activeUid || pmgBusy) return;
        pmgBusy = true;
        const oldUid = activeUid;
        hub.nativeTick(() => pmgPx.callMethod('passEventOnRoute', { eorId: oldUid }))
            .catch(() => {})
            .then(() => {
                if (releaseGuidance && ownGuidanceActive) {
                    return hub.nativeTick(() => pmgPx.callMethod('setGuidanceState', {
                        guidanceState: 'INACTIVE',
                        guidingProvider: 'NONE',
                    })).then(() => {
                        ownGuidanceActive = false;
                        pushedRoadSig = '';
                    }, () => {
                        ownGuidanceActive = false;
                        pushedRoadSig = '';
                    });
                }
                return null;
            })
            .then(() => {
                pmgBusy = false;
                activeUid = null;
                activeAlertSig = '';
                activeAlertDist = 0;
                activeAlertShownDist = 0;
                st.alertKind = null;
                st.alertDist = null;
            });
    }

    function pushCountry(countryKey, now) {
        if (!adasPx || !st.adasUp || countryBusy) return;
        const payload = buildSysInfoPayload(countryKey, Math.floor(process.uptime()) || 1, getSysEnums());
        if (!payload) return;
        countryBusy = true;
        hub.nativeTick(() => adasPx.setValue('navigationSystemInformation', payload)).then(() => {
            countryBusy = false;
            countrySent = countryKey;
            lastCountryAt = now;
            st.country = countryKey;
            st.countryCode = payload.statusCountryCodingNavigation;
            st.countryPushes++;
            st.countryError = null;
        }, (e) => {
            countryBusy = false;
            lastCountryAt = now;
            st.countryError = String((e && e.message) || e).slice(0, 140);
        });
    }

    function syncSliFile(lim, nxt, ndist, wantCountry, tlDist, t) {
        if (lim || wantCountry) {
            const tlVal = (Number.isFinite(Number(tlDist)) && Number(tlDist) > 0 && Number(tlDist) <= 250)
                ? Math.round(Number(tlDist)) : 0;
            const fKey = 'cur=' + (lim || 0) + ' next=' + (nxt || 0) + ' dist=' + (ndist || 0)
                + ' country=' + (wantCountry ? wantCountry.toUpperCase() : '-')
                + (tlVal ? ' tl=' + tlVal : '') + '\n';
            if (fKey !== sliFileKey || t - lastSliFileAt >= SLI_FILE_REFRESH_MS) {
                try {
                    writeAtomic(sliFile, fKey);
                    sliFileKey = fKey;
                    lastSliFileAt = t;
                } catch (e) {}
            }
        } else if (sliFileKey) {
            removeFile(sliFile);
            sliFileKey = '';
        }
    }

    function update(want, now) {
        if (stopped) return;
        const w = want || {};
        const t = now || Date.now();
        const active = !!w.active;
        const wantCountry = (w.country && typeof w.country === 'string' && Object.prototype.hasOwnProperty.call(COUNTRY_CODES, w.country.trim().toLowerCase()))
            ? w.country.trim().toLowerCase() : null;
        const needAdas = active || !!wantCountry;
        st.active = active;
        const sliH = sliHook.poll(t);
        const iconH = iconHook.poll(t);
        st.hooks = {
            sli: { requested: sliH.requested, loaded: sliH.loaded, confirmed: sliH.confirmed, disabled: sliH.disabled },
            icon: { requested: iconH.requested, loaded: iconH.loaded, confirmed: iconH.confirmed, disabled: iconH.disabled },
        };
        const iconLoaded = isCustomIconsActive(t);
        st.customIcons = iconLoaded;
        if (iconLoaded && !coreIconsReady) {
            coreIconsReady = true;
            try { oemIcons.ensureCoreIcons(iconsDir); } catch (e) { coreIconsReady = false; }
        }

        if (!needAdas) {
            syncSliFile(0, 0, 0, null, 0, t);
            clearAdas(t);
            if (activeUid) sendClearAlert(true);
            countrySent = null;
            st.country = null;
            st.countryCode = null;
            st.countryError = null;
            return;
        }

        initProxies(t);
        if (w.chimeEnabled) initGongProxy();
        if (Number.isFinite(Number(w.chimeSeq)) && Number(w.chimeSeq) > lastChimeSeq) {
            lastChimeSeq = Number(w.chimeSeq);
            playGreenChime();
        }

        /* 0. KAFAS4 Traffic Light Country Unlock (`0xb51d` `navigationSystemInformation`) */
        if (wantCountry) {
            if (adasPx && st.adasUp && !countryBusy && (wantCountry !== countrySent || t - lastCountryAt >= COUNTRY_REFRESH_MS)) {
                pushCountry(wantCountry, t);
            }
        } else {
            countrySent = null;
            st.country = null;
            st.countryCode = null;
            st.countryError = null;
        }

        const tlDist = w.tlDist ? Math.max(0, Math.round(Number(w.tlDist))) : 0;

        if (!active) {
            syncSliFile(0, 0, 0, wantCountry, tlDist, t);
            clearAdas(t);
            if (activeUid) sendClearAlert(true);
            return;
        }

        /* 1. Speed Limit Injection (`0xb51d` + `/run/bimmer-drive/sli`) */
        const lim = roundLimit5(w.sliLimit) || null;
        const nxt = roundLimit5(w.sliNext) || null;
        const ndist = w.sliNextDist ? Math.max(0, Math.round(Number(w.sliNextDist))) : 0;

        syncSliFile(lim, nxt, ndist, wantCountry, tlDist, t);
        /* While the hook in HBAdasMgu is patching AdasMgu's own messages it carries the limit inside
           the real segment (street type, lanes, radius). Our own setValue would overwrite that with a
           made-up segment once a second, so it only runs while the hook is not doing the job. */
        st.sliCarried = !!(lim && sliH.carrying);
        if (lim && st.sliCarried) {
            st.sliLimit = lim;
            st.sliNext = nxt;
            if (sliSentLimit !== null) { sliSentLimit = null; sliSentNext = null; }
            const activeSeg = (sliH && sliH.seg >= 1 && sliH.seg <= 253) ? sliH.seg : null;
            const hasCluster = w.clusterLimit !== undefined && w.clusterLimit !== null && Number.isFinite(Number(w.clusterLimit));
            const clusterMismatch = hasCluster && Number(w.clusterLimit) !== lim;
            const limitChanged = lastCarriedLimit !== null && lastCarriedLimit !== lim;
            lastCarriedLimit = lim;
            if (activeSeg && (limitChanged || clusterMismatch) && (limitChanged || t - lastSegRefreshAt >= SEG_REFRESH_MS)) {
                pushActiveSegment(lim, nxt, ndist, activeSeg, t);
            }
        } else if (lim) {
            lastCarriedLimit = null;
            if (lim !== sliSentLimit || nxt !== sliSentNext || t - lastSliAt >= SLI_REFRESH_MS) {
                pushAdas(lim, nxt, ndist, t);
            }
        } else {
            lastCarriedLimit = null;
            clearAdas(t);
        }

        /* 2. Camera / Red-Light Alert Injection (`0xfb35`) */
        const extBusy = !!(w.extNavActive || st.extGuiding);
        const roadDesc = resolveRoadDesc(w.roadName);
        st.road = extractRoadText(roadDesc);
        if (ownGuidanceActive && roadDesc) syncPmgRoad(roadDesc, roadDesc !== liveGuidanceRoad);
        if (w.alert && pmgPx && st.pmgUp && !pmgBusy) {
            const distM = Math.max(10, Math.min(30000, Math.round(Number(w.alert.dist) || 300)));
            const shownDistM = roundEorDistance(distM);
            const sig = String(w.alert.kind || 'camera') + '|' + String(w.alert.speed || 0) + '|' + String(w.alert.label || '');
            if (!activeUid) {
                const uid = String(99000 + (++uidSeq % 900));
                sendAddAlert(uid, w.alert, w.speedKmh, extBusy, sig, distM, t, roadDesc);
            } else if (sig !== activeAlertSig || (shownDistM !== activeAlertShownDist && t - lastAlertAt >= ALERT_REFRESH_MS)) {
                /* Update EOR in-place on color/type or quantized distance change so HUD never flickers LoadingIndicator */
                sendUpdateAlert(activeUid, w.alert, w.speedKmh, extBusy, sig, distM, t);
            }
        } else if (!w.alert && activeUid && !pmgBusy) {
            sendClearAlert(!extBusy);
        }
    }

    function stop() {
        stopped = true;
        if (sliFileKey) {
            removeFile(sliFile);
            sliFileKey = '';
        }
        if (adasPx && st.adasUp && sliSentLimit !== null) {
            try {
                const payload = buildAdasPayloads(null, null, 0, ++seq);
                adasPx.setValue('currentSegmentNavGraph2', payload.currentSegmentNavGraph2).catch(() => {});
                adasPx.setValue('speedLimitProfileNavGraph2', payload.speedLimitProfileNavGraph2).catch(() => {});
                adasPx.setValue('navGraph', payload.navGraph).catch(() => {});
            } catch (e) {}
        }
        if (pmgPx && st.pmgUp && activeUid) {
            const oldUid = activeUid;
            activeUid = null;
            try {
                pmgPx.callMethod('passEventOnRoute', { eorId: oldUid }).catch(() => {}).then(() => {
                    if (ownGuidanceActive) {
                        ownGuidanceActive = false;
                        pushedRoadSig = '';
                        return pmgPx.callMethod('setGuidanceState', { guidanceState: 'INACTIVE', guidingProvider: 'NONE' }).catch(() => {});
                    }
                    return null;
                });
            } catch (e) {}
        }
    }

    return {
        update,
        stop,
        status: () => Object.assign({}, st),
    };
}

module.exports = {
    createOemBridge,
    createHookMonitor,
    pidHasLib,
    encodeLimitEnum,
    encodeProfileEnum,
    buildAdasPayloads,
    selectGuidingStep,
    roundEorDistance,
    buildSpeedCameraEor,
    enumKeyByValue,
    resolveSysInfoEnums,
    buildSysInfoPayload,
    makeNavIconId,
    resolveAlertIconId,
    NAV_ICON_IDS,
    COUNTRY_CODES,
    SLI_REFRESH_MS,
    ALERT_REFRESH_MS,
    COUNTRY_REFRESH_MS,
    ADD_UPDATE_DELAY_MS,
};
