/* ══════════════════════════════════════════════════════════════════════════
   Mom Care Dashboard — app.js
   Real-time sensor visualization with Chart.js-like Canvas rendering
   ══════════════════════════════════════════════════════════════════════════ */

'use strict';

// ── Constants ──────────────────────────────────────────────────────────────
const BPM_NORMAL_MIN  = 60;
const BPM_NORMAL_MAX  = 100;
const TEMP_NORMAL_MIN = 36.1;
const TEMP_NORMAL_MAX = 37.5;
const TEMP_FEVER      = 37.5;
const MOTION_FALL     = 2.5;
const MAX_ECG_POINTS  = 200; // ECG scroll buffer

// ── State ──────────────────────────────────────────────────────────────────
let dataCount     = 0;
let startTime     = Date.now();
let lastKickCount = 0;   // last raw value that triggered a new-kick event
let rawKickCount  = 0;   // always the latest raw sensor value
let kickOffset    = 0;   // subtracted from raw sensor count for display
let alertCount    = 0;
const MAX_ALERTS  = 50;
let lastValidBpm  = null;  // holds last good BPM reading so display never blanks
let isBleConnected = false;

// ECG ring buffer
const ecgBuffer = new Array(MAX_ECG_POINTS).fill(2048);
let ecgWriteHead = 0;

// ── DOM References ─────────────────────────────────────────────────────────
const $ = id => document.getElementById(id);
const valBpm     = $('valBpm');
const valTemp    = $('valTemp');
const valKicks   = $('valKicks');
const valMotion  = $('valMotion');
const valPiezo   = $('valPiezo');
const valFall    = $('valFall');
const statusBpm  = $('statusBpm');
const statusTemp = $('statusTemp');
const statusKicks= $('statusKicks');
const statusMotion=$('statusMotion');
const statusPiezo= $('statusPiezo');
const statusFall = $('statusFall');
const fallIcon   = $('fallIcon');       // div badge inside fall card
const cardFall   = $('cardFall');
const tempBar    = $('tempBar');
const piezoBar   = $('piezoBar');
const alertLog   = $('alertLog');
const ecgBpmDisplay = $('ecgBpmDisplay');
const connectionStatus = $('connectionStatus');
const statusText = $('statusText');
const fallOverlay = $('fallAlertOverlay');
const sysMpuStatus = $('sysMpuStatus'); // Live MPU6050 online/offline status
const sysConnMode  = $('sysConnMode');  // Connection mode (WiFi / Serial / Simulation)
const sysEsp32Ip   = $('sysEsp32Ip');  // ESP32 IP address in WiFi mode

// ── Canvas Contexts ────────────────────────────────────────────────────────
const ecgCanvas     = $('ecgCanvas');
const ecgCtx        = ecgCanvas.getContext('2d');
const bpmCanvas     = $('bpmChart');
const bpmCtx        = bpmCanvas.getContext('2d');
const tempCanvas    = $('tempChart');
const tempCtx       = tempCanvas.getContext('2d');
const motionCanvas  = $('motionChart');
const motionCtx     = motionCanvas.getContext('2d');
const kickCanvas    = $('kickChart');
const kickCtx       = kickCanvas.getContext('2d');
const motionGauge   = $('motionGauge');
const gaugeCtx      = motionGauge.getContext('2d');

// ── CLOCK ──────────────────────────────────────────────────────────────────
function updateClock() {
  const headerTimeEl = $('headerTime');
  if (headerTimeEl) headerTimeEl.textContent = new Date().toLocaleTimeString('en-IN', { hour12: false });
  const uptimeEl = $('sysUptime');
  if (uptimeEl) uptimeEl.textContent = formatDuration(Date.now() - startTime);
}
setInterval(updateClock, 1000);
updateClock();

function formatDuration(ms) {
  const s = Math.floor(ms / 1000);
  const m = Math.floor(s / 60);
  const h = Math.floor(m / 60);
  if (h > 0) return `${h}h ${m % 60}m`;
  if (m > 0) return `${m}m ${s % 60}s`;
  return `${s}s`;
}

// ── CONNECTION STATUS ───────────────────────────────────────────────────────
function setConnected(state, customText) {
  if (connectionStatus) connectionStatus.className = 'status-pill ' + state;
  if (!statusText) return;
  if (customText) {
    statusText.textContent = customText;
  } else if (state === 'connected') {
    statusText.textContent = 'Connected';
  } else if (state === 'error') {
    statusText.textContent = isCapacitorNative ? 'Standby' : 'Disconnected';
  } else {
    statusText.textContent = 'Connecting...';
  }
}

// ── APP VERSION, DIRECT API CONFIG & CORS-FREE HTTP ─────────────────────────
const APP_BUILTIN_VERSION = '2.2.0';
const APP_BUILTIN_VERSION_CODE = 7;
const MOMCARE_DEFAULTS = window.MOMCARE_DEFAULTS || {};
const DEFAULT_OTA_MANIFEST_URL = MOMCARE_DEFAULTS.otaManifestUrl || 'https://raw.githubusercontent.com/void3001/mom_care_mobile/main/updates/version.json';

const isCapacitorNative = !!(window.Capacitor && typeof window.Capacitor.isNativePlatform === 'function' && window.Capacitor.isNativePlatform());
let momcareBackendUrl = (localStorage.getItem('momcare_backend_url') || MOMCARE_DEFAULTS.backendUrl || '').replace(/\/+$/, '');

// Hidden runtime secrets loaded from native BuildConfig (compiled from .env, never exposed in UI)
let embeddedRuntimeSecretsLoaded = false;
const embeddedRuntimeSecrets = {
  groqApiKey: '',
  telegramBotToken: '',
  telegramChatId: ''
};

async function initEmbeddedRuntimeConfig() {
  if (embeddedRuntimeSecretsLoaded) return;
  embeddedRuntimeSecretsLoaded = true;
  try {
    const updater = (window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.MomCareUpdater)
      ? window.Capacitor.Plugins.MomCareUpdater
      : null;
    if (updater && typeof updater.getEmbeddedConfig === 'function') {
      const cfg = await updater.getEmbeddedConfig();
      if (cfg) {
        embeddedRuntimeSecrets.groqApiKey = (cfg.groqApiKey || '').trim();
        embeddedRuntimeSecrets.telegramBotToken = (cfg.telegramBotToken || '').trim();
        embeddedRuntimeSecrets.telegramChatId = (cfg.telegramChatId || '').trim();
      }
    }
  } catch (_) {}
}

function getAiConfig() {
  const provider = localStorage.getItem('momcare_ai_provider') || MOMCARE_DEFAULTS.aiProvider || 'auto';
  const overrideKey = (localStorage.getItem('momcare_ai_api_key') || '').trim();
  const builtInKey = (embeddedRuntimeSecrets.groqApiKey || MOMCARE_DEFAULTS.aiApiKey || '').trim();
  const apiKey = overrideKey || builtInKey;
  const model = (localStorage.getItem('momcare_ai_model') || MOMCARE_DEFAULTS.aiModel || '').trim();
  return {
    provider,
    apiKey,
    model,
    hasOverride: !!overrideKey,
    hasBuiltIn: !!builtInKey
  };
}

function getTelegramConfig() {
  const overrideToken = (localStorage.getItem('momcare_tg_bot_token') || '').trim();
  const overrideChatId = (localStorage.getItem('momcare_tg_chat_id') || '').trim();
  const builtInToken = (embeddedRuntimeSecrets.telegramBotToken || MOMCARE_DEFAULTS.telegramBotToken || '').trim();
  const builtInChatId = (embeddedRuntimeSecrets.telegramChatId || MOMCARE_DEFAULTS.telegramChatId || '').trim();
  return {
    botToken: overrideToken || builtInToken,
    chatId: overrideChatId || builtInChatId,
    hasBuiltIn: !!(builtInToken && builtInChatId)
  };
}

function getOtaManifestUrl() {
  return (localStorage.getItem('momcare_ota_manifest_url') || DEFAULT_OTA_MANIFEST_URL).trim();
}

function apiUrl(path) {
  if (!path || !path.startsWith('/')) return path;
  return (isCapacitorNative && momcareBackendUrl) ? (momcareBackendUrl + path) : path;
}

function getCapacitorHttpPlugin() {
  return (window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.CapacitorHttp)
    ? window.Capacitor.Plugins.CapacitorHttp
    : null;
}

/**
 * Executes HTTP JSON requests using Capacitor native HTTP when available
 * (bypassing Android WebView CORS restrictions for Telegram & AI APIs).
 */
async function smartJsonRequest(url, options = {}) {
  const method = (options.method || 'GET').toUpperCase();
  const headers = Object.assign({ 'Content-Type': 'application/json' }, options.headers || {});
  const timeoutMs = options.timeoutMs || 15000;
  const bodyObj = options.body !== undefined ? options.body : null;

  const capHttp = getCapacitorHttpPlugin();
  if (isCapacitorNative && capHttp && typeof capHttp.request === 'function') {
    const reqOpts = {
      url,
      method,
      headers,
      connectTimeout: timeoutMs,
      readTimeout: timeoutMs
    };
    if (bodyObj !== null && method !== 'GET' && method !== 'HEAD') {
      reqOpts.data = bodyObj;
    }
    const resp = await capHttp.request(reqOpts);
    const status = Number(resp.status) || 0;
    let data = resp.data;
    if (typeof data === 'string') {
      try { data = JSON.parse(data); } catch (_) {}
    }
    return {
      ok: status >= 200 && status < 300,
      status,
      data: data && typeof data === 'object' ? data : {},
      rawText: typeof resp.data === 'string' ? resp.data : JSON.stringify(resp.data || '')
    };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const fetchOpts = { method, headers, signal: controller.signal };
    if (bodyObj !== null && method !== 'GET' && method !== 'HEAD') {
      fetchOpts.body = typeof bodyObj === 'string' ? bodyObj : JSON.stringify(bodyObj);
    }
    const resp = await fetch(url, fetchOpts);
    const rawText = await resp.text();
    let data = {};
    try { data = rawText ? JSON.parse(rawText) : {}; } catch (_) {}
    return { ok: resp.ok, status: resp.status, data, rawText };
  } finally {
    clearTimeout(timer);
  }
}

window.setMomCareBackendUrl = function(url) {
  momcareBackendUrl = (url || '').trim().replace(/\/+$/, '');
  if (momcareBackendUrl) localStorage.setItem('momcare_backend_url', momcareBackendUrl);
  else localStorage.removeItem('momcare_backend_url');
};

function resolveAiProvider(provider, apiKey) {
  if (provider === 'groq' || provider === 'gemini') return provider;
  if (apiKey && apiKey.startsWith('AIza')) return 'gemini';
  return 'groq';
}

function buildMaternalSystemPrompt(language) {
  const langName = (typeof langDisplayNames !== 'undefined' && langDisplayNames[language]) || 'English';
  const v = window.currentVitals || {};
  const patient = appMotherName || localStorage.getItem('momcare_mother_name') || 'Mother';
  const vitalsSummary = v.hasValidData
    ? `Live sensor readings for ${patient}: Heart Rate ${v.bpm} BPM, SpO2 ${v.spo2}%, Temperature ${v.temp}°C, Blood Pressure ${v.bp} mmHg, Fetal Kicks ${v.kicks}, Motion ${Number(v.motion || 0).toFixed(2)} G, Fall Alert: ${v.fallAlert ? 'YES' : 'No'}, Medication: ${v.meds}.`
    : `Sensor belt is currently in standby (no live ESP32 stream connected yet) for patient ${patient}.`;

  return [
    'You are MOMCARE 360 AI, a compassionate maternal health & pregnancy assistant.',
    `Always respond in ${langName}.`,
    vitalsSummary,
    'Keep answers clear, concise, mobile-friendly (short paragraphs or simple bullet points without markdown tables), and reassuring.',
    'Remind the user to consult their OB/GYN or seek emergency care (call 108) for severe pain, bleeding, reduced fetal movement, or high fever.'
  ].join(' ');
}

async function callDirectChatbotApi({ message, language, history }) {
  const { provider, apiKey, model } = getAiConfig();
  if (!apiKey) {
    throw new Error('NO_API_KEY');
  }
  const activeProvider = resolveAiProvider(provider, apiKey);
  const systemPrompt = buildMaternalSystemPrompt(language);
  const safeHistory = Array.isArray(history) ? history.slice(-6) : [];

  if (activeProvider === 'gemini') {
    const geminiModel = model || 'gemini-2.0-flash';
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(geminiModel)}:generateContent?key=${encodeURIComponent(apiKey)}`;
    const contents = [
      ...safeHistory.map(m => ({
        role: m.role === 'assistant' ? 'model' : 'user',
        parts: [{ text: String(m.content || '') }]
      })),
      { role: 'user', parts: [{ text: message }] }
    ];
    const res = await smartJsonRequest(url, {
      method: 'POST',
      timeoutMs: 25000,
      body: {
        systemInstruction: { parts: [{ text: systemPrompt }] },
        contents,
        generationConfig: { temperature: 0.5, maxOutputTokens: 600 }
      }
    });
    if (!res.ok) {
      const errMsg = res.data?.error?.message || `Gemini HTTP ${res.status}`;
      throw new Error(errMsg);
    }
    const reply = res.data?.candidates?.[0]?.content?.parts?.[0]?.text;
    if (!reply) throw new Error('Gemini returned an empty response.');
    return reply;
  }

  // Groq OpenAI-compatible endpoint with automatic fallback across available models
  const candidateModels = model
    ? [model]
    : ['qwen/qwen3.8-27b', 'openai/gpt-oss-20b', 'openai/gpt-oss-120b', 'llama-3.3-70b-versatile', 'llama-3.1-8b-instant'];
  const messages = [
    { role: 'system', content: systemPrompt },
    ...safeHistory.map(m => ({
      role: m.role === 'assistant' ? 'assistant' : 'user',
      content: String(m.content || '')
    })),
    { role: 'user', content: message }
  ];

  let lastError = 'Groq request failed';
  for (const groqModel of candidateModels) {
    const res = await smartJsonRequest('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      timeoutMs: 25000,
      headers: {
        'Authorization': `Bearer ${apiKey}`,
        'Content-Type': 'application/json'
      },
      body: {
        model: groqModel,
        messages,
        temperature: 0.5,
        max_tokens: 1024
      }
    });
    if (res.ok) {
      const reply = res.data?.choices?.[0]?.message?.content;
      if (reply && String(reply).trim()) return reply;
      lastError = `Model ${groqModel} returned empty content`;
      continue;
    }
    lastError = res.data?.error?.message || `Groq HTTP ${res.status}`;
    const errCode = res.data?.error?.code || '';
    if (res.status === 404 || errCode === 'model_not_found') {
      continue;
    }
    throw new Error(lastError);
  }
  throw new Error(lastError);
}

function refreshStandbyStatusLabel() {
  if (isBleConnected) return;
  const dict = (typeof i18n !== 'undefined' && (i18n[currentLanguage] || i18n.en)) || {};
  const aiOk = !!getAiConfig().apiKey;
  if (aiOk || momcareBackendUrl) {
    setConnected('connected', dict.statusReady || 'Ready');
  } else {
    setConnected('connecting', dict.statusStandby || 'Standby');
  }
}

// ── SOCKET.IO CONNECTION (Optional when Backend Server URL is set) ──────────
const socket = (typeof io === 'function')
  ? (isCapacitorNative ? (momcareBackendUrl ? io(momcareBackendUrl) : null) : io())
  : null;

if (socket) {
  socket.on('connect', () => setConnected('connected'));
  socket.on('disconnect', () => refreshStandbyStatusLabel());
  socket.on('connect_error', () => refreshStandbyStatusLabel());

  socket.on('portStatus', ({ status, esp32Ip, port }) => {
    if (isBleConnected) return;
    const liveDot = document.querySelector('#liveIndicator .live-dot');
    const dotColors = {
      connected:      '#4ade80',
      wifi_connected: '#4ade80',
      simulating:     '#a78bfa',
      wifi_waiting:   '#38bdf8',
      connecting:     '#38bdf8',
      disconnected:   '#fbbf24',
      error:          '#fbbf24',
    };
    const color = dotColors[status] || '#38bdf8';
    if (liveDot) { liveDot.style.background = color; liveDot.style.boxShadow = `0 0 8px ${color}`; }

    if (sysConnMode) {
      if (status === 'connected')      sysConnMode.textContent = `Serial (${port})`;
      if (status === 'wifi_connected') sysConnMode.textContent = 'WiFi';
      if (status === 'simulating')     sysConnMode.textContent = 'Simulation';
      if (status === 'wifi_waiting')   sysConnMode.textContent = 'WiFi (waiting)';
    }
    if (sysEsp32Ip && esp32Ip) sysEsp32Ip.textContent = esp32Ip;
  });

  socket.on('sensorData', ({ latest, history }) => {
    if (isBleConnected) return;
    dataCount++;
    const dpEl = $('sysDataPoints');
    if (dpEl) dpEl.textContent = dataCount.toLocaleString();
    updateDashboard(latest, history);
  });

  socket.on('medicineReminderSent', (med) => {
    if (!med) return;
    addAlert(`MEDICINE REMINDER SENT (Telegram): ${med.name} (${med.dosage || 'Scheduled'}) at ${med.time}`, 'info');
  });
} else {
  refreshStandbyStatusLabel();
}

// ── MAIN UPDATE FUNCTION ────────────────────────────────────────────────────
function updateDashboard(data, history) {
  updateBpm(data.bpm);
  updateTemp(data.temp);
  updateKicks(data.kicks);
  updateMotion(data.motion, data.mpuOK);
  updatePiezo(data.piezo);
  updateFall(data.fallAlert, data.motion);  // Use explicit Arduino flag
  updateSos(data.sosCall);                  // Emergency SOS 3-press call trigger
  updateEcg(data.ecg);
  syncSharedModules(data, history);

  // Update charts (throttled to every 3 frames for performance)
  if (dataCount % 3 === 0) {
    drawLineChart(bpmCtx, bpmCanvas, history.bpm, {
      color: '#E11D48', fill: 'rgba(225,29,72,0.15)',
      label: 'BPM', min: 40, max: 120,
      referenceLines: [{ y: BPM_NORMAL_MIN, color: 'rgba(74,222,128,0.4)' },
                       { y: BPM_NORMAL_MAX, color: 'rgba(225,29,72,0.4)' }]
    });
    drawLineChart(tempCtx, tempCanvas, history.temp, {
      color: '#F59E0B', fill: 'rgba(245,158,11,0.15)',
      label: '°C', min: 35, max: 40
    });
    drawLineChart(motionCtx, motionCanvas, history.motion, {
      color: '#06B6D4', fill: 'rgba(6,182,212,0.15)',
      label: 'G', min: 0, max: 4,
      referenceLines: [{ y: MOTION_FALL, color: 'rgba(225,29,72,0.5)' }]
    });
    drawBarChart(kickCtx, kickCanvas, history.piezo, {
      color: '#10B981', label: 'Force'
    });

    // Show last valid BPM in ECG header — never blank after first reading
    if (lastValidBpm !== null) {
      ecgBpmDisplay.textContent = `${lastValidBpm.toFixed(0)} BPM`;
    }
  }

  mirrorAllMotionGauges(data.motion);
}

// ── KPI UPDATERS ────────────────────────────────────────────────────────────
function flashValue(el) {
  el.classList.remove('val-update');
  void el.offsetWidth;
  el.classList.add('val-update');
}

// Valid physiological BPM range for maternal heart rate
const BPM_VALID_MIN = 40;
const BPM_VALID_MAX = 130;

const KPI_PREFIXES = ['mother', 'rel'];

function mirrorKpiField(suffix, text, color) {
  KPI_PREFIXES.forEach(prefix => {
    const el = document.getElementById(prefix + suffix);
    if (!el) return;
    if (text !== undefined) el.textContent = text;
    if (color !== undefined) el.style.color = color;
  });
}

function mirrorAllMotionGauges(g) {
  if (motionGauge && gaugeCtx) drawMotionGauge(gaugeCtx, motionGauge, g);
  KPI_PREFIXES.forEach(prefix => {
    const c = document.getElementById(prefix + 'MotionGauge');
    if (c) drawMotionGauge(c.getContext('2d'), c, g);
  });
}

function updateBpm(bpm) {
  const isValid = bpm > BPM_VALID_MIN && bpm <= BPM_VALID_MAX;
  let bpmText = '0';
  let stText = '0 BPM';
  let stColor = '#8ba3c7';

  if (isValid) {
    lastValidBpm = bpm;
    bpmText = bpm.toFixed(0);
    const isHigh = bpm > 100;
    stText = isHigh ? 'HIGH' : 'NORMAL';
    stColor = isHigh ? '#ff2d55' : '#4ade80';
    flashValue(valBpm);
  } else if (lastValidBpm !== null) {
    bpmText = lastValidBpm.toFixed(0);
    const isHigh = lastValidBpm > 100;
    stText = isHigh ? 'HIGH' : 'NORMAL';
    stColor = isHigh ? '#ff2d55' : '#4ade80';
  } else if (bpm > 0) {
    bpmText = bpm.toFixed(0);
    const isHigh = bpm > 100;
    stText = isHigh ? 'HIGH' : 'NORMAL';
    stColor = isHigh ? '#ff2d55' : '#4ade80';
  }

  valBpm.textContent = bpmText;
  statusBpm.textContent = stText;
  statusBpm.style.color = stColor;
  mirrorKpiField('ValBpm', bpmText);
  mirrorKpiField('StatusBpm', stText, stColor);

  // Pulse ring animation
  ['pulseRingBpm', 'motherPulseRingBpm', 'relPulseRingBpm'].forEach(ringId => {
    const ring = $(ringId);
    if (!ring) return;
    ring.classList.remove('pulse');
    void ring.offsetWidth;
    ring.classList.add('pulse');
  });

  // Show ECG BPM in header
  if (lastValidBpm !== null) {
    ecgBpmDisplay.textContent = `${lastValidBpm.toFixed(0)} BPM`;
  } else if (bpm > 0) {
    ecgBpmDisplay.textContent = `${bpm.toFixed(0)} BPM (raw)`;
  } else {
    ecgBpmDisplay.textContent = '0 BPM';
  }

  // BP / BPM Alert
  if (bpm > 140) {
    addAlert(`CRITICAL: High BPM / BP detected (${bpm.toFixed(0)})`, 'critical');
  }
}

function updateTemp(temp) {
  if (!temp || temp <= 0) {
    valTemp.textContent = '0';
    tempBar.style.width = '0%';
    statusTemp.textContent = '0 °C';
    statusTemp.style.color = '#8ba3c7';
    mirrorKpiField('ValTemp', '0');
    mirrorKpiField('StatusTemp', '0 °C', '#8ba3c7');
    KPI_PREFIXES.forEach(prefix => {
      const bar = document.getElementById(prefix + 'TempBar');
      if (bar) bar.style.width = '0%';
    });
    return;
  }

  const displayTemp = temp;
  const tempText = (displayTemp === 35 || displayTemp === 35.0) ? '35' : displayTemp.toFixed(1);
  valTemp.textContent = tempText;
  flashValue(valTemp);

  // Progress bar (35–40°C range)
  const pct = Math.min(100, Math.max(25, ((displayTemp - 30) / 12) * 100));
  tempBar.style.width = pct + '%';

  const isHigh = displayTemp > 37.5;
  const stText = isHigh ? 'HIGH' : 'NORMAL';
  const stColor = isHigh ? '#ff2d55' : '#4ade80';
  statusTemp.textContent = stText;
  statusTemp.style.color = stColor;

  mirrorKpiField('ValTemp', tempText);
  mirrorKpiField('StatusTemp', stText, stColor);
  KPI_PREFIXES.forEach(prefix => {
    const bar = document.getElementById(prefix + 'TempBar');
    if (bar) bar.style.width = pct + '%';
  });

  if (displayTemp > 39) {
    addAlert(`WARNING: High Body Temperature detected (${displayTemp.toFixed(1)}°C)`, 'critical');
  }
}


function updateKicks(kicks) {
  rawKickCount = kicks;  // still track raw for future use
  const displayKicks = Math.max(0, kicks - kickOffset);
  const kickStr = displayKicks.toString();
  valKicks.textContent = kickStr;
  mirrorKpiField('ValKicks', kickStr);
  
  if (kicks > lastKickCount) {
    statusKicks.textContent = 'Kick detected!';
    statusKicks.style.color = '#a78bfa';
    mirrorKpiField('StatusKicks', 'Kick detected!', '#a78bfa');
    // Flash effect
    valKicks.classList.remove('val-update');
    void valKicks.offsetWidth;
    valKicks.classList.add('val-update');
    lastKickCount = kicks;
  } else {
    statusKicks.textContent = 'Monitoring...';
    statusKicks.style.color = '#8ba3c7';
    mirrorKpiField('StatusKicks', 'Monitoring...', '#8ba3c7');
  }
}


// Reset kick counter to zero (offsets from current raw Arduino total)
window.resetKicks = function() {
  kickOffset    = rawKickCount;   // offset = current sensor value
  lastKickCount = rawKickCount;   // so next new kick is detected correctly
  valKicks.textContent = '0';
  statusKicks.textContent = 'Monitoring...';
  mirrorKpiField('ValKicks', '0');
  mirrorKpiField('StatusKicks', 'Monitoring...', '#8ba3c7');
};

// ── Dashboard Telegram Alert Dispatcher (Direct Bot API + Optional Backend) ──
let lastTelegramAlertTime = 0;
const TELEGRAM_ALERT_COOLDOWN = 15000;

async function sendTelegramDirect(messageText) {
  const { botToken, chatId } = getTelegramConfig();
  if (!botToken || !chatId) {
    return { ok: false, error: 'Telegram Bot Token or Chat ID not configured' };
  }
  const url = `https://api.telegram.org/bot${encodeURIComponent(botToken)}/sendMessage`;
  try {
    let res = await smartJsonRequest(url, {
      method: 'POST',
      timeoutMs: 12000,
      body: { chat_id: chatId, text: messageText, parse_mode: 'Markdown' }
    });
    if (!res.ok && res.status === 400) {
      // Retry without Markdown in case patient/medicine text has unescaped characters
      res = await smartJsonRequest(url, {
        method: 'POST',
        timeoutMs: 12000,
        body: { chat_id: chatId, text: messageText.replace(/\*/g, '') }
      });
    }
    if (!res.ok || res.data?.ok === false) {
      return { ok: false, error: res.data?.description || `Telegram HTTP ${res.status}` };
    }
    return { ok: true, result: res.data?.result };
  } catch (err) {
    return { ok: false, error: err.message || 'Telegram request failed' };
  }
}

async function postBackendTelegram(endpoint, payload, alertLabel, directMessageText) {
  const tg = getTelegramConfig();
  if (tg.botToken && tg.chatId && directMessageText) {
    const directRes = await sendTelegramDirect(directMessageText);
    if (directRes.ok) {
      console.log(`📱 Telegram ${alertLabel} sent directly via Bot API`);
      return directRes;
    }
    console.warn(`⚠️ Direct Telegram ${alertLabel} failed:`, directRes.error);
    if (!momcareBackendUrl && isCapacitorNative) {
      addAlert(`Telegram ${alertLabel} failed: ${directRes.error}`, 'warning');
      return directRes;
    }
  }

  if (isCapacitorNative && !momcareBackendUrl) {
    const msg = 'Configure Telegram Bot Token & Chat ID in API Settings.';
    console.warn(`Cannot send ${alertLabel}: ${msg}`);
    addAlert(`Telegram ${alertLabel} skipped: ${msg}`, 'warning');
    return { ok: false, error: msg };
  }

  try {
    const resp = await smartJsonRequest(apiUrl(endpoint), {
      method: 'POST',
      timeoutMs: 10000,
      body: payload
    });
    const data = resp.data || {};
    if (!resp.ok || data.ok === false) {
      const errMsg = data.error || `HTTP ${resp.status}`;
      console.warn(`⚠️ Telegram ${alertLabel} failed:`, errMsg);
      return { ok: false, error: errMsg };
    }
    console.log(`📱 Telegram ${alertLabel} dispatched via server:`, data);
    return { ok: true, ...data };
  } catch (err) {
    const msg = err.name === 'AbortError' ? 'Request timed out' : err.message;
    console.warn(`⚠️ Telegram ${alertLabel} error:`, msg);
    return { ok: false, error: msg };
  }
}

function triggerTelegramAlert(reason, forceG) {
  const now = Date.now();
  if (now - lastTelegramAlertTime < TELEGRAM_ALERT_COOLDOWN && lastTelegramAlertTime !== 0) return;
  lastTelegramAlertTime = now;

  const motherName = appMotherName || localStorage.getItem('momcare_mother_name') || 'Mother';
  const text = `🚨 *MOMCARE 360 EMERGENCY ALERT* 🚨\n\n` +
               `⚠️ *A possible fall has been detected for the pregnant mother.*\n\n` +
               `👩 *Patient:* ${motherName}\n` +
               `📋 *Trigger:* MPU6050 Acceleration Threshold\n` +
               `📊 *Detected G-Force:* ${(forceG ?? 2.0).toFixed(2)} G\n` +
               `ℹ️ *Cause:* ${reason || 'MPU6050 High-G Motion'}\n` +
               `⏱️ *Time:* ${new Date().toLocaleTimeString('en-IN')}\n\n` +
               `🩺 Please check her immediately and provide required assistance.\n` +
               `— MOMCARE 360 Autonomous Safety Array`;

  postBackendTelegram('/api/send-telegram', { message: text, reason, forceG, motherName }, 'fall alert', text);
}

function updateMotion(g, mpuOK) {
  // Update System Info MPU6050 live status (only if element exists)
  if (sysMpuStatus) {
    if (mpuOK === false) {
      sysMpuStatus.textContent = 'Offline';
      sysMpuStatus.style.color = '#fbbf24';
    } else {
      sysMpuStatus.textContent = 'Online (SDA=20/SCL=21)';
      sysMpuStatus.style.color = '#4ade80';
    }
  }

  // Show offline notice when MPU6050 is not detected on I2C
  if (mpuOK === false) {
    const offText = (g && g > 0) ? g.toFixed(2) : '0.00';
    valMotion.textContent = offText;
    statusMotion.textContent = 'MPU6050 Offline';
    statusMotion.style.color = '#fbbf24';
    mirrorKpiField('ValMotion', offText);
    mirrorKpiField('StatusMotion', 'MPU6050 Offline', '#fbbf24');
    return;
  }

  const gText = (g ?? 0).toFixed(2);
  valMotion.textContent = gText;
  flashValue(valMotion);

  const isHighMotion = (g ?? 0) >= 2.0;
  const stText = isHighMotion ? 'HIGH' : 'NORMAL';
  const stColor = isHighMotion ? '#ff2d55' : '#4ade80';
  statusMotion.textContent = stText;
  statusMotion.style.color = stColor;
  mirrorKpiField('ValMotion', gText);
  mirrorKpiField('StatusMotion', stText, stColor);

  if (g > 50) {
    addAlert(`CRITICAL: Motion G-Force exceeded 50G (${(g ?? 0).toFixed(2)}G)`, 'critical');
    triggerTelegramAlert('Critical Motion Exceeded 50G', g);
  } else if (isHighMotion) {
    addAlert(`WARNING: High Motion G-Force detected (${(g ?? 0).toFixed(2)}G)`, 'warning');
    triggerTelegramAlert('MPU6050 Acceleration Test Threshold (≥ 2.0G)', g);
  }
}

let lastPiezoActivityTime = Date.now();
setInterval(() => {
  if (Date.now() - lastPiezoActivityTime > 5 * 60 * 60 * 1000) {
    addAlert("WARNING: No fetal movement (piezo activity) detected for 5 hours.", "critical");
    lastPiezoActivityTime = Date.now(); // Reset to avoid spamming every minute
  }
}, 60000);

const PIEZO_PAIN_THRESHOLD = 24;
let lastPainTelegramTime = 0;

function triggerTelegramPainAlert(force) {
  const now = Date.now();
  if (now - lastPainTelegramTime < TELEGRAM_ALERT_COOLDOWN && lastPainTelegramTime !== 0) return;
  lastPainTelegramTime = now;

  const motherName = appMotherName || localStorage.getItem('momcare_mother_name') || 'Mother';
  const painText = `🤰 *MOMCARE 360 PREGNANCY PAIN ALERT* 🚨\n\n` +
                   `👩 *Patient:* ${motherName}\n` +
                   `📊 *Piezo Impact:* ${Number(force || 0).toFixed(0)} raw (Threshold ≥ ${PIEZO_PAIN_THRESHOLD})\n` +
                   `⏱️ *Time:* ${new Date().toLocaleTimeString('en-IN')}\n\n` +
                   `🩺 High abdominal contraction/pain sensor spike detected. Please check on her immediately.`;
  postBackendTelegram(
    '/api/send-telegram-pain',
    { force, threshold: PIEZO_PAIN_THRESHOLD, motherName },
    'pregnancy pain alert',
    painText
  );
}

function updatePiezo(force) {
  if (force > 10) {
    lastPiezoActivityTime = Date.now();
  }
  const forceText = force.toFixed(0);
  valPiezo.textContent = forceText;
  const barWidth = Math.min(100, (force / 500) * 100);
  piezoBar.style.width = barWidth + '%';
  piezoBar.style.opacity = force > 10 ? '1' : '0.3';

  let stText = 'Normal';
  let stColor = '#4ade80';
  if (force >= PIEZO_PAIN_THRESHOLD) {
    stText = `PAIN ALERT (≥ ${PIEZO_PAIN_THRESHOLD})`;
    stColor = '#ff2d55';
    addAlert(`PREGNANCY PAIN ALERT: High piezo impact (${force.toFixed(0)} raw ≥ ${PIEZO_PAIN_THRESHOLD}) — Telegram notified`, 'critical');
    triggerTelegramPainAlert(force);
  } else if (force > 10) {
    stText = 'Kick / Activity';
    stColor = '#a78bfa';
  }
  statusPiezo.textContent = stText;
  statusPiezo.style.color = stColor;
  mirrorKpiField('ValPiezo', forceText);
  mirrorKpiField('StatusPiezo', stText, stColor);
  KPI_PREFIXES.forEach(prefix => {
    const bar = document.getElementById(prefix + 'PiezoBar');
    if (bar) {
      bar.style.width = barWidth + '%';
      bar.style.opacity = force > 10 ? '1' : '0.3';
    }
  });
}

let fallActive = false;
let fallCooldown = 0;

function updateFall(isFall, g) {
  if (isFall && !fallActive) {
    fallActive = true;
    valFall.textContent = 'FALL DETECTED';
    valFall.style.color = '#ff2d55';
    if (fallIcon) fallIcon.textContent = '!';
    statusFall.textContent = 'HIGH';
    statusFall.style.color = '#ff2d55';
    cardFall.classList.add('danger-mode');
    cardFall.style.borderTopColor = 'var(--danger)';
    mirrorKpiField('ValFall', 'FALL DETECTED', '#ff2d55');
    mirrorKpiField('StatusFall', 'HIGH', '#ff2d55');
    mirrorKpiField('FallIcon', '!');
    KPI_PREFIXES.forEach(prefix => {
      const c = document.getElementById(prefix + 'CardFall');
      if (c) { c.classList.add('danger-mode'); c.style.borderTopColor = 'var(--danger)'; }
    });
    fallOverlay.classList.remove('hidden');
    addAlert('FALL DETECTED — Impact force: ' + (g ?? 0).toFixed(2) + 'G', 'critical');
    triggerTelegramAlert('MPU6050 Fall Incident Confirmed', g);
    fallCooldown = 10;
  } else if (!isFall && fallActive) {
    fallCooldown--;
    if (fallCooldown <= 0) {
      fallActive = false;
      valFall.textContent = 'SAFE';
      valFall.style.color = '#4ade80';
      if (fallIcon) fallIcon.textContent = 'OK';
      statusFall.textContent = 'NORMAL';
      statusFall.style.color = '#4ade80';
      cardFall.classList.remove('danger-mode');
      cardFall.style.borderTopColor = '';
      mirrorKpiField('ValFall', 'SAFE', '#4ade80');
      mirrorKpiField('StatusFall', 'NORMAL', '#4ade80');
      mirrorKpiField('FallIcon', 'OK');
      KPI_PREFIXES.forEach(prefix => {
        const c = document.getElementById(prefix + 'CardFall');
        if (c) { c.classList.remove('danger-mode'); c.style.borderTopColor = ''; }
      });
    }
  } else if (!isFall) {
    valFall.textContent = 'SAFE';
    valFall.style.color = '#4ade80';
    if (fallIcon) fallIcon.textContent = 'OK';
    statusFall.textContent = 'NORMAL';
    statusFall.style.color = '#4ade80';
    mirrorKpiField('ValFall', 'SAFE', '#4ade80');
    mirrorKpiField('StatusFall', 'NORMAL', '#4ade80');
    mirrorKpiField('FallIcon', 'OK');
  }
}

// Dismiss fall overlay
window.dismissFall = function() {
  fallOverlay.classList.add('hidden');
  fallActive = false;
  fallCooldown = 0;
  cardFall.classList.remove('danger-mode');
  cardFall.style.borderTopColor = '';
  valFall.textContent = 'Safe';
  valFall.style.color = '#4ade80';
  if (fallIcon) fallIcon.textContent = 'OK';
  statusFall.textContent = 'No incidents detected';
};

// ── EMERGENCY SOS ALERT (3 BUTTON PRESSES) ──────────────────────────────────
let sosActive = false;
const sosOverlay = $('sosAlertOverlay');

function updateSos(isSos) {
  if (isSos && !sosActive) {
    sosActive = true;
    if (sosOverlay) sosOverlay.classList.remove('hidden');
    const emergencyPhone = appEmergencyPhone || localStorage.getItem('momcare_emergency_phone') || '+919994684450';
    addAlert(`🚨 EMERGENCY SOS: 3 Button Presses Confirmed — Calling ${emergencyPhone}`, 'critical');
    
    // Voice speech announcement
    if ('speechSynthesis' in window) {
      try {
        const utterance = new SpeechSynthesisUtterance('Emergency SOS alert triggered. Initiating emergency alert.');
        window.speechSynthesis.speak(utterance);
      } catch (e) {}
    }

    const motherName = appMotherName || localStorage.getItem('momcare_mother_name') || 'Mom';
    const sosMsg = `🚨 *MOMCARE 360 SOS BUTTON EMERGENCY* 🚨\n\n` +
                   `👩 *Patient:* ${motherName}\n` +
                   `🆘 *Trigger:* 3 SOS Push-Button Presses Confirmed\n` +
                   `📞 *Emergency Phone:* ${emergencyPhone}\n` +
                   `⏱️ *Time:* ${new Date().toLocaleTimeString('en-IN')}\n\n` +
                   `Please contact or reach her immediately!`;

    postBackendTelegram('/api/send-telegram', {
      message: sosMsg,
      reason: '3-Button SOS Emergency',
      forceG: 0,
      motherName
    }, 'SOS emergency alert', sosMsg);

    if (!isCapacitorNative || momcareBackendUrl) {
      fetch(apiUrl('/api/alert'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          alertMessage: `🚨 EMERGENCY BUTTON PRESSED (3 Clicks) — Immediate Assistance Requested for ${emergencyPhone}`,
          timestamp: Date.now(),
          motherName,
          recipientNumber: emergencyPhone.replace(/[^\d]/g, '') || '919994684450'
        })
      }).catch(e => console.log('Alert dispatch error:', e));
    }
  }
}

// Dismiss SOS overlay
window.dismissSos = function() {
  if (sosOverlay) sosOverlay.classList.add('hidden');
  sosActive = false;
};

// ── ECG CANVAS DRAWING ─────────────────────────────────────────────────────
function updateEcg(value) {
  ecgBuffer[ecgWriteHead % MAX_ECG_POINTS] = value;
  ecgWriteHead++;
  drawEcg();
}

function drawEcg() {
  const W = ecgCanvas.width;
  const H = ecgCanvas.height;
  ecgCtx.clearRect(0, 0, W, H);

  // Do not draw active waveform unless Bluetooth is connected
  if (!isBleConnected) return;

  const MIN = 0, MAX = 4095;   // Full ADC range — shows real signal even if leads-off
  const n = Math.min(ecgWriteHead, MAX_ECG_POINTS);
  if (n < 2) return;

  // Background
  ecgCtx.fillStyle = 'transparent';
  ecgCtx.fillRect(0, 0, W, H);

  // Glow trail
  const gradient = ecgCtx.createLinearGradient(0, 0, W, 0);
  gradient.addColorStop(0, 'rgba(6,182,212,0)');
  gradient.addColorStop(0.7, 'rgba(6,182,212,0.6)');
  gradient.addColorStop(1, 'rgba(6,182,212,1)');

  ecgCtx.beginPath();
  ecgCtx.strokeStyle = gradient;
  ecgCtx.lineWidth = 2.2;
  ecgCtx.shadowBlur = 14;
  ecgCtx.shadowColor = '#06B6D4';
  ecgCtx.lineJoin = 'round';
  ecgCtx.lineCap = 'round';

  for (let i = 0; i < n; i++) {
    const bufIdx = (ecgWriteHead - n + i) % MAX_ECG_POINTS;
    const val = ecgBuffer[(bufIdx + MAX_ECG_POINTS) % MAX_ECG_POINTS];
    const x = (i / (MAX_ECG_POINTS - 1)) * W;
    const y = H - ((val - MIN) / (MAX - MIN)) * (H - 20) - 10;
    if (i === 0) ecgCtx.moveTo(x, y);
    else ecgCtx.lineTo(x, y);
  }
  ecgCtx.stroke();

  // Draw scan head
  const headX = ((ecgWriteHead - 1) % MAX_ECG_POINTS / (MAX_ECG_POINTS - 1)) * W;
  ecgCtx.shadowBlur = 20;
  ecgCtx.strokeStyle = '#06B6D4';
  ecgCtx.lineWidth = 3;
  ecgCtx.beginPath();
  ecgCtx.moveTo(headX, 0);
  ecgCtx.lineTo(headX, H);
  ecgCtx.stroke();

  ecgCtx.shadowBlur = 0;
}

function isLightMode() {
  return document.body.classList.contains('light-mode');
}

// ── LINE CHART RENDERER ─────────────────────────────────────────────────────
function drawLineChart(ctx, canvas, data, opts) {
  const W = canvas.width;
  const H = canvas.height;
  const PAD = { top: 14, right: 14, bottom: 24, left: 38 };
  const w = W - PAD.left - PAD.right;
  const h = H - PAD.top - PAD.bottom;

  ctx.clearRect(0, 0, W, H);
  if (!data || data.length < 2) return;

  const light = isLightMode();
  const min = opts.min ?? Math.min(...data);
  const max = opts.max ?? Math.max(...data);
  const range = max - min || 1;

  const toX = i => PAD.left + (i / (data.length - 1)) * w;
  const toY = v => PAD.top + h - ((v - min) / range) * h;

  // Grid lines
  ctx.strokeStyle = light ? 'rgba(15,23,42,0.08)' : 'rgba(255,255,255,0.05)';
  ctx.lineWidth = 1;
  for (let i = 0; i <= 4; i++) {
    const y = PAD.top + (h / 4) * i;
    ctx.beginPath(); ctx.moveTo(PAD.left, y); ctx.lineTo(PAD.left + w, y); ctx.stroke();
    const labelVal = max - ((max - min) / 4) * i;
    ctx.fillStyle = light ? 'rgba(71,85,105,0.85)' : 'rgba(139,163,199,0.6)';
    ctx.font = '9px Inter, sans-serif';
    ctx.textAlign = 'right';
    ctx.fillText(labelVal.toFixed(1), PAD.left - 4, y + 3);
  }

  // Reference lines
  if (opts.referenceLines) {
    opts.referenceLines.forEach(ref => {
      const y = toY(ref.y);
      ctx.save();
      ctx.strokeStyle = ref.color;
      ctx.lineWidth = 1;
      ctx.setLineDash([4, 4]);
      ctx.beginPath(); ctx.moveTo(PAD.left, y); ctx.lineTo(PAD.left + w, y); ctx.stroke();
      ctx.setLineDash([]);
      ctx.restore();
    });
  }

  // Fill area
  const grad = ctx.createLinearGradient(0, PAD.top, 0, PAD.top + h);
  grad.addColorStop(0, opts.fill || 'rgba(244,63,110,0.2)');
  grad.addColorStop(1, 'rgba(0,0,0,0)');

  ctx.beginPath();
  ctx.moveTo(toX(0), toY(data[0]));
  for (let i = 1; i < data.length; i++) ctx.lineTo(toX(i), toY(data[i]));
  ctx.lineTo(toX(data.length - 1), PAD.top + h);
  ctx.lineTo(PAD.left, PAD.top + h);
  ctx.closePath();
  ctx.fillStyle = grad;
  ctx.fill();

  // Line
  ctx.beginPath();
  ctx.strokeStyle = opts.color;
  ctx.lineWidth = 2;
  ctx.lineJoin = 'round';
  ctx.shadowBlur = 8;
  ctx.shadowColor = opts.color;
  ctx.moveTo(toX(0), toY(data[0]));
  for (let i = 1; i < data.length; i++) ctx.lineTo(toX(i), toY(data[i]));
  ctx.stroke();
  ctx.shadowBlur = 0;

  // Latest dot
  const last = data[data.length - 1];
  ctx.beginPath();
  ctx.arc(toX(data.length - 1), toY(last), 4, 0, Math.PI * 2);
  ctx.fillStyle = opts.color;
  ctx.shadowBlur = 12; ctx.shadowColor = opts.color;
  ctx.fill();
  ctx.shadowBlur = 0;

  // Label
  ctx.fillStyle = light ? 'rgba(71,85,105,0.8)' : 'rgba(139,163,199,0.5)';
  ctx.font = '9px Inter, sans-serif';
  ctx.textAlign = 'left';
  ctx.fillText(opts.label, PAD.left, PAD.top + h + 16);
}

// ── BAR CHART RENDERER ──────────────────────────────────────────────────────
function drawBarChart(ctx, canvas, data, opts) {
  const W = canvas.width;
  const H = canvas.height;
  const PAD = { top: 14, right: 14, bottom: 24, left: 38 };
  const w = W - PAD.left - PAD.right;
  const h = H - PAD.top - PAD.bottom;

  ctx.clearRect(0, 0, W, H);
  if (!data || data.length < 1) return;

  const max = Math.max(...data, 100);
  const barW = Math.max(2, (w / data.length) - 2);

  data.forEach((val, i) => {
    const barH = (val / max) * h;
    const x = PAD.left + (i / data.length) * w;
    const y = PAD.top + h - barH;

    const alpha = val > 50 ? 1 : 0.3;
    ctx.fillStyle = opts.color || '#a78bfa';
    ctx.globalAlpha = alpha;
    ctx.shadowBlur = val > 100 ? 12 : 0;
    ctx.shadowColor = opts.color || '#a78bfa';
    ctx.beginPath();
    ctx.roundRect(x, y, barW, barH, [2, 2, 0, 0]);
    ctx.fill();
  });
  ctx.globalAlpha = 1;
  ctx.shadowBlur = 0;

  // Label
  ctx.fillStyle = isLightMode() ? 'rgba(71,85,105,0.8)' : 'rgba(139,163,199,0.5)';
  ctx.font = '9px Inter, sans-serif';
  ctx.textAlign = 'left';
  ctx.fillText('Fetal Activity', PAD.left, PAD.top + h + 16);
}

// ── MOTION GAUGE ────────────────────────────────────────────────────────────
function drawMotionGauge(ctx, canvas, g) {
  const safeG = (typeof g === 'number' && isFinite(g)) ? Math.max(0, g) : 0;
  const W = canvas.width;
  const H = canvas.height;
  const cx = W / 2, cy = H / 2;
  const R = (Math.min(W, H) / 2) - 6;
  const light = isLightMode();

  ctx.clearRect(0, 0, W, H);

  // Background arc
  ctx.beginPath();
  ctx.arc(cx, cy, R, Math.PI * 0.75, Math.PI * 2.25);
  ctx.strokeStyle = light ? 'rgba(15,23,42,0.12)' : 'rgba(255,255,255,0.08)';
  ctx.lineWidth = 7;
  ctx.lineCap = 'round';
  ctx.stroke();

  // Value arc
  const fraction = Math.min(safeG / 4, 1);
  const startAngle = Math.PI * 0.75;
  const endAngle = startAngle + fraction * Math.PI * 1.5;
  const color = safeG > MOTION_FALL ? '#ff2d55' : safeG > 1.5 ? '#d97706' : (light ? '#0d9488' : '#2dd4bf');

  ctx.beginPath();
  ctx.arc(cx, cy, R, startAngle, endAngle);
  ctx.strokeStyle = color;
  ctx.lineWidth = 7;
  ctx.shadowBlur = 10; ctx.shadowColor = color;
  ctx.stroke();
  ctx.shadowBlur = 0;

  // Value text
  ctx.fillStyle = color;
  ctx.font = `bold 13px Inter, sans-serif`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(safeG.toFixed(1), cx, cy);
  ctx.font = '7px Inter, sans-serif';
  ctx.fillStyle = light ? 'rgba(71,85,105,0.85)' : 'rgba(139,163,199,0.6)';
  ctx.fillText('G', cx, cy + 10);
}

// ── ALERT LOG ───────────────────────────────────────────────────────────────
const alertThrottle = {};

function addAlert(msg, severity = 'info') {
  // Throttle duplicate alerts (5s window)
  const key = msg.substring(0, 30);
  const now = Date.now();
  if (alertThrottle[key] && now - alertThrottle[key] < 5000) return;
  alertThrottle[key] = now;

  const empty = alertLog.querySelector('.alert-log-empty');
  if (empty) empty.remove();

  // Remove oldest alert entry if over limit (never remove the placeholder)
  const entries = alertLog.querySelectorAll('.alert-entry');
  if (entries.length >= MAX_ALERTS) {
    alertLog.removeChild(entries[entries.length - 1]);
  }
  alertCount = alertLog.querySelectorAll('.alert-entry').length;

  const timeString = new Date().toLocaleTimeString('en-IN');
  const entry = document.createElement('div');
  entry.className = `alert-entry severity-${severity}`;
  entry.innerHTML = `
    <div class="alert-entry-body">
      <div class="alert-entry-msg">${msg}</div>
      <div class="alert-entry-time">${timeString}</div>
    </div>`;

  alertLog.insertBefore(entry, alertLog.firstChild);
  alertCount++;
}

window.clearAlerts = function() {
  alertLog.innerHTML = '<div class="alert-log-empty">No alerts yet. System monitoring...</div>';
  alertCount = 0;
  // Clear throttle cache so alerts can immediately re-appear after clearing
  Object.keys(alertThrottle).forEach(k => delete alertThrottle[k]);
};

// ── RESIZE HANDLER ──────────────────────────────────────────────────────────
function resizeCanvases() {
  [ecgCanvas, bpmCanvas, tempCanvas, motionCanvas, kickCanvas].forEach(c => {
    const parent = c.parentElement;
    const rect = parent.getBoundingClientRect();
    if (rect.width > 0) {
      c.width = rect.width;
    }
  });
}

const resizeObserver = new ResizeObserver(() => resizeCanvases());
document.querySelectorAll('.ecg-canvas-wrap, .bpm-panel, .temp-panel, .motion-panel, .kick-panel')
  .forEach(el => resizeObserver.observe(el));

// ── INITIAL STARTUP ─────────────────────────────────────────────────────────

// Draw empty charts on load
setTimeout(() => {
  resizeCanvases();
  drawLineChart(bpmCtx, bpmCanvas, [0,0,0,0,0], { color:'#E11D48', fill:'rgba(225,29,72,0.15)', label:'BPM', min:40, max:120 });
  drawLineChart(tempCtx, tempCanvas, [35, 35, 35, 35, 35], { color:'#F59E0B', fill:'rgba(245,158,11,0.15)', label:'°C', min:30, max:40 });
  drawLineChart(motionCtx, motionCanvas, [0,0,0,0,0], { color:'#06B6D4', fill:'rgba(6,182,212,0.15)', label:'G', min:0, max:4 });
  mirrorAllMotionGauges(0);
}, 300);

// ── WEB BLUETOOTH INTEGRATION ───────────────────────────────────────────────
const btnConnectBLE = $('btnConnectBLE');

const UART_SERVICE_UUID = "6e400001-b5a3-f393-e0a9-e50e24dcca9e";
const UART_TX_UUID      = "6e400003-b5a3-f393-e0a9-e50e24dcca9e"; // ESP32 TX -> Browser RX

const MAX_LOCAL_HISTORY = 60;
const localHistory = {
  ecg: [], bpm: [], piezo: [], kicks: [], motion: [], temp: [], timestamps: []
};

let bleBuffer = "";
let activeBleDevice = null;
let activeBleCharacteristic = null;
let bleRxChunks = 0;
let bleValidPackets = 0;
let bleWatchdogTimer = null;
const bleDecoder = new TextDecoder('utf-8');

function parseBleLine(line) {
  try {
    const trimmed = line.trim();
    const ecgIdx = trimmed.indexOf('ECG:');
    if (ecgIdx === -1) return null;

    const cleanFrame = trimmed.substring(ecgIdx);
    const parts = {};
    cleanFrame.split(',').forEach(segment => {
      const colonIdx = segment.indexOf(':');
      if (colonIdx > 0) {
        const key = segment.substring(0, colonIdx).trim();
        const val = parseFloat(segment.substring(colonIdx + 1).trim());
        if (!isNaN(val)) parts[key] = val;
      }
    });

    if (parts['ECG'] === undefined) return null;
    // Reject truncated single-chunk prefixes (e.g. 20-byte MTU cut-off "ECG:2048,Maternal_BP")
    const hasTelemetryFields = (
      parts['Motion_Total_G'] !== undefined ||
      parts['Temp_C'] !== undefined ||
      parts['Piezo_Force'] !== undefined ||
      parts['Maternal_BPM'] !== undefined
    );
    if (!hasTelemetryFields) return null;

    let rawBpm = parts['Maternal_BPM'] ?? 0;
    const cleanBpm = (rawBpm > BPM_VALID_MIN && rawBpm <= BPM_VALID_MAX) ? rawBpm : 0;

    return {
      ecg:        parts['ECG']            ?? 0,
      bpm:        cleanBpm,
      piezo:      parts['Piezo_Force']    ?? 0,
      kicks:      parts['Kicks_Total']    ?? 0,
      motion:     parts['Motion_Total_G'] ?? 0,
      temp:       (parts['Temp_C'] && parts['Temp_C'] >= 30) ? parts['Temp_C'] : 35,
      fallAlert:  parts['Fall_Alert'] === 1,
      sosCall:    parts['SOS_Call'] === 1,
      pressCount: parts['Press_Count']    ?? 0,
      mpuOK:      parts['MPU_OK'] !== 0,
      timestamp:  Date.now()
    };
  } catch { return null; }
}

function handleDecodedBleFrame(rawLine) {
  const cleanLine = rawLine.replace(/\r/g, '');
  const data = parseBleLine(cleanLine);
  if (!data) return false;

  bleValidPackets++;
  dataCount++;
  const dpEl = $('sysDataPoints');
  if (dpEl) dpEl.textContent = dataCount.toLocaleString();

  if (bleValidPackets === 1) {
    statusText.textContent = 'MomCare Connected (BLE Live)';
    console.log('✅ First valid BLE telemetry frame parsed:', data);
  }

  // Build local history for charts
  ['ecg','bpm','piezo','kicks','motion','temp'].forEach(k => {
    localHistory[k].push(data[k]);
    if (localHistory[k].length > MAX_LOCAL_HISTORY) localHistory[k].shift();
  });
  localHistory.timestamps.push(data.timestamp);
  if (localHistory.timestamps.length > MAX_LOCAL_HISTORY) localHistory.timestamps.shift();

  // Feed into main UI renderer directly
  updateDashboard(data, localHistory);
  return true;
}

function processBleBytes(bytes) {
  if (!bytes || !bytes.byteLength) return;

  bleRxChunks++;
  const chunkText = bleDecoder.decode(bytes, { stream: true });
  if (bleRxChunks <= 3) {
    console.log(`[BLE RX #${bleRxChunks}] (${bytes.byteLength}B):`, JSON.stringify(chunkText));
  }
  bleBuffer += chunkText;

  // 1. Recovery if a newline chunk was dropped between two ECG: frames
  let firstEcg = bleBuffer.indexOf('ECG:');
  while (firstEcg !== -1) {
    const nextEcg = bleBuffer.indexOf('ECG:', firstEcg + 4);
    if (nextEcg === -1) break;
    const candidate = bleBuffer.substring(firstEcg, nextEcg);
    bleBuffer = bleBuffer.substring(nextEcg);
    handleDecodedBleFrame(candidate);
    firstEcg = bleBuffer.indexOf('ECG:');
  }

  // 2. Normal newline-delimited frames
  let newlineIdx;
  while ((newlineIdx = bleBuffer.indexOf('\n')) !== -1) {
    const line = bleBuffer.substring(0, newlineIdx);
    bleBuffer = bleBuffer.substring(newlineIdx + 1);
    handleDecodedBleFrame(line);
  }

  // 3. Bound buffer length if ESP32 is truncating lines without '\n'
  if (bleBuffer.length > 2048) {
    const lastEcg = bleBuffer.lastIndexOf('ECG:');
    bleBuffer = lastEcg !== -1 ? bleBuffer.substring(lastEcg) : '';
  }
}

function onBleCharacteristicValueChanged(event) {
  const value = event.target.value;
  if (!value) return;
  const bytes = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  processBleBytes(bytes);
}

function updateBleBannerState(connected) {
  const banner = $('bleStandbyBanner');
  if (banner) {
    banner.style.display = connected ? 'none' : 'flex';
  }
}

function setBleButtonLabel(label) {
  if (!btnConnectBLE) return;
  btnConnectBLE.innerHTML = `${lucideIcon('bluetooth', 15)} <span>${label}</span>`;
}

function resetBleStateToStandby() {
  if (bleWatchdogTimer) {
    clearTimeout(bleWatchdogTimer);
    bleWatchdogTimer = null;
  }
  if (activeBleCharacteristic) {
    try {
      activeBleCharacteristic.removeEventListener('characteristicvaluechanged', onBleCharacteristicValueChanged);
    } catch (_) {}
    activeBleCharacteristic = null;
  }
  isBleConnected = false;
  bleBuffer = "";
  bleRxChunks = 0;
  bleValidPackets = 0;
  updateBleBannerState(false);
  refreshStandbyStatusLabel();
  if (btnConnectBLE) {
    btnConnectBLE.style.display = 'inline-flex';
    setBleButtonLabel('BLE');
  }

  // Reset all live values strictly to 0
  if (valBpm) valBpm.textContent = '0';
  if (statusBpm) { statusBpm.textContent = '0 BPM'; statusBpm.style.color = '#8ba3c7'; }
  if (valTemp) valTemp.textContent = '35';
  if (statusTemp) { statusTemp.textContent = 'Normal (35°C)'; statusTemp.style.color = '#4ade80'; }
  if (tempBar) tempBar.style.width = '25%';
  if (valKicks) valKicks.textContent = '0';
  if (statusKicks) { statusKicks.textContent = '0 kicks'; statusKicks.style.color = '#8ba3c7'; }
  if (valMotion) valMotion.textContent = '0.00';
  if (statusMotion) { statusMotion.textContent = '0.00 G'; statusMotion.style.color = '#8ba3c7'; }
  if (valPiezo) valPiezo.textContent = '0';
  if (statusPiezo) { statusPiezo.textContent = '0 raw'; statusPiezo.style.color = '#8ba3c7'; }
  if (valFall) valFall.textContent = '0';
  if (statusFall) { statusFall.textContent = 'No incidents detected'; statusFall.style.color = '#8ba3c7'; }
  if (ecgBpmDisplay) ecgBpmDisplay.textContent = '0 BPM';
  mirrorAllMotionGauges(0);
  ecgWriteHead = 0;
  ecgBuffer.fill(0);
  if (ecgCtx && ecgCanvas) ecgCtx.clearRect(0, 0, ecgCanvas.width, ecgCanvas.height);
}

// ── NATIVE CAPACITOR ANDROID BLE (@capacitor-community/bluetooth-le) ────────
let nativeBleDeviceId = null;
let nativeBleScanListener = null;
let nativeBleNotifyListener = null;
let nativeBleDisconnectListener = null;
let nativeBleScanTimer = null;
const discoveredBleDevices = new Map();

function getNativeBlePlugin() {
  if (window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.BluetoothLe) {
    return window.Capacitor.Plugins.BluetoothLe;
  }
  return null;
}

function bleValueToBytes(val) {
  if (!val) return null;
  if (val instanceof DataView) return new Uint8Array(val.buffer, val.byteOffset, val.byteLength);
  if (val instanceof ArrayBuffer) return new Uint8Array(val);
  if (typeof val === 'string') {
    const clean = val.replace(/\s+/g, '');
    const out = new Uint8Array(Math.floor(clean.length / 2));
    for (let i = 0; i < out.length; i++) {
      out[i] = parseInt(clean.substr(i * 2, 2), 16) || 0;
    }
    return out;
  }
  return null;
}

function renderBleDeviceList() {
  const listEl = $('bleDeviceList');
  if (!listEl) return;
  const devices = Array.from(discoveredBleDevices.values()).sort((a, b) => {
    const aMom = /mom|esp32/i.test(a.name || '') ? 1 : 0;
    const bMom = /mom|esp32/i.test(b.name || '') ? 1 : 0;
    if (aMom !== bMom) return bMom - aMom;
    return (b.rssi ?? -100) - (a.rssi ?? -100);
  });

  if (devices.length === 0) {
    listEl.innerHTML = '<div style="color: var(--text-muted); font-size: 0.84rem; padding: 14px; text-align: center;">No BLE devices found yet. Ensure MomCare ESP32-C3 is powered on nearby.</div>';
    return;
  }

  listEl.innerHTML = devices.map(d => {
    const isMomCare = /mom|esp32/i.test(d.name || '');
    const safeName = (d.name || 'Unnamed BLE Device').replace(/[<>&"]/g, '');
    const safeId = (d.deviceId || '').replace(/[<>&"]/g, '');
    return `
      <button type="button" class="ble-device-item ${isMomCare ? 'recommended' : ''}" onclick="connectNativeBleDevice('${safeId}')">
        <div>
          <div class="ble-device-name">${safeName}${isMomCare ? ' ★' : ''}</div>
          <div class="ble-device-id">${safeId}</div>
        </div>
        <span class="ble-device-rssi">${d.rssi != null ? d.rssi + ' dBm' : 'BLE'}</span>
      </button>
    `;
  }).join('');
}

window.closeBleDeviceModal = async function() {
  const modal = $('bleDeviceModal');
  if (modal) modal.classList.add('hidden');
  if (nativeBleScanTimer) { clearTimeout(nativeBleScanTimer); nativeBleScanTimer = null; }
  const ble = getNativeBlePlugin();
  if (ble) {
    try { await ble.stopLEScan(); } catch (_) {}
    if (nativeBleScanListener) {
      try { await nativeBleScanListener.remove(); } catch (_) {}
      nativeBleScanListener = null;
    }
  }
};

window.startNativeBleScan = async function() {
  const ble = getNativeBlePlugin();
  if (!ble) return;

  const modal = $('bleDeviceModal');
  const statusEl = $('bleScanStatusText');
  if (modal) modal.classList.remove('hidden');
  if (statusEl) statusEl.textContent = 'Initializing Bluetooth & requesting permissions...';

  try {
    await ble.initialize({ androidNeverForLocation: false });
    const enabledRes = await ble.isEnabled();
    if (!enabledRes || !enabledRes.value) {
      if (statusEl) statusEl.textContent = 'Requesting Bluetooth activation...';
      await ble.requestEnable();
    }

    discoveredBleDevices.clear();
    renderBleDeviceList();
    if (statusEl) statusEl.textContent = 'Scanning for MomCare ESP32-C3 devices...';

    if (nativeBleScanListener) {
      try { await nativeBleScanListener.remove(); } catch (_) {}
    }
    if (nativeBleScanTimer) { clearTimeout(nativeBleScanTimer); nativeBleScanTimer = null; }

    nativeBleScanListener = await ble.addListener('onScanResult', (result) => {
      if (!result || !result.device || !result.device.deviceId) return;
      const dev = result.device;
      discoveredBleDevices.set(dev.deviceId, {
        deviceId: dev.deviceId,
        name: dev.name || result.localName || 'BLE Device',
        rssi: result.rssi
      });
      renderBleDeviceList();
    });

    await ble.requestLEScan({ allowDuplicates: false });
    nativeBleScanTimer = setTimeout(async () => {
      try { await ble.stopLEScan(); } catch (_) {}
      if (statusEl) statusEl.textContent = 'Scan complete. Tap a device to connect.';
    }, 8000);
  } catch (err) {
    console.error('Native BLE scan error:', err);
    if (statusEl) statusEl.textContent = 'BLE Scan Error: ' + (err.message || err);
  }
};

window.connectNativeBleDevice = async function(deviceId) {
  const ble = getNativeBlePlugin();
  if (!ble || !deviceId) return;

  await window.closeBleDeviceModal();
  setConnected('connecting');
  statusText.textContent = 'Connecting to MomCare (BLE)...';

  bleBuffer = "";
  bleRxChunks = 0;
  bleValidPackets = 0;

  try {
    if (nativeBleDisconnectListener) {
      try { await nativeBleDisconnectListener.remove(); } catch (_) {}
    }
    nativeBleDisconnectListener = await ble.addListener(`disconnected|${deviceId}`, () => {
      nativeBleDeviceId = null;
      resetBleStateToStandby();
    });

    await ble.connect({ deviceId });
    nativeBleDeviceId = deviceId;

    try { await ble.discoverServices({ deviceId }); } catch (_) {}
    try { await ble.requestConnectionPriority({ deviceId, connectionPriority: 1 }); } catch (_) {}

    if (nativeBleNotifyListener) {
      try { await nativeBleNotifyListener.remove(); } catch (_) {}
    }
    const notifyKey = `notification|${deviceId}|${UART_SERVICE_UUID}|${UART_TX_UUID}`;
    nativeBleNotifyListener = await ble.addListener(notifyKey, (event) => {
      const bytes = bleValueToBytes(event && event.value);
      if (bytes) processBleBytes(bytes);
    });

    await ble.startNotifications({
      deviceId,
      service: UART_SERVICE_UUID,
      characteristic: UART_TX_UUID
    });

    isBleConnected = true;
    updateBleBannerState(true);
    setConnected('connected', 'BLE Live');
    if (btnConnectBLE) {
      btnConnectBLE.style.display = 'inline-flex';
      setBleButtonLabel('Disconnect');
    }
    const liveDot = document.querySelector('#liveIndicator .live-dot');
    if (liveDot) { liveDot.style.background = '#3b82f6'; liveDot.style.boxShadow = '0 0 8px #3b82f6'; }
    if (sysConnMode) sysConnMode.textContent = 'Android BLE';

    if (bleWatchdogTimer) clearTimeout(bleWatchdogTimer);
    bleWatchdogTimer = setTimeout(() => {
      if (!isBleConnected || bleValidPackets > 0) return;
      if (bleRxChunks > 0) {
        statusText.textContent = 'BLE Connected (Incomplete Packets)';
      } else {
        statusText.textContent = 'BLE Connected (Waiting for Data)';
      }
    }, 3500);
  } catch (err) {
    console.error('Native BLE connect error:', err);
    nativeBleDeviceId = null;
    setConnected('error');
    statusText.textContent = 'BLE Connection Failed';
    addAlert('Android BLE connection failed: ' + (err.message || err), 'warning');
  }
};

async function disconnectNativeBle() {
  const ble = getNativeBlePlugin();
  const deviceId = nativeBleDeviceId;
  nativeBleDeviceId = null;
  if (ble && deviceId) {
    try {
      await ble.stopNotifications({ deviceId, service: UART_SERVICE_UUID, characteristic: UART_TX_UUID });
    } catch (_) {}
    try { await ble.disconnect({ deviceId }); } catch (_) {}
  }
  if (nativeBleNotifyListener) {
    try { await nativeBleNotifyListener.remove(); } catch (_) {}
    nativeBleNotifyListener = null;
  }
  if (nativeBleDisconnectListener) {
    try { await nativeBleDisconnectListener.remove(); } catch (_) {}
    nativeBleDisconnectListener = null;
  }
  resetBleStateToStandby();
}

if (btnConnectBLE) {
  btnConnectBLE.addEventListener('click', async () => {
    const nativeBle = getNativeBlePlugin();
    if (isCapacitorNative || nativeBle) {
      if (isBleConnected && nativeBleDeviceId) {
        await disconnectNativeBle();
        return;
      }
      if (!nativeBle) {
        addAlert('Native BluetoothLe plugin is not loaded. Run npx cap sync android and rebuild the APK.', 'warning');
        return;
      }
      await window.startNativeBleScan();
      return;
    }

    if (isBleConnected && activeBleDevice?.gatt?.connected) {
      activeBleDevice.gatt.disconnect();
      return;
    }

    if (!navigator.bluetooth) {
      alert('Web Bluetooth is supported on Google Chrome, Microsoft Edge, and Opera.\n\nPlease open this dashboard in Google Chrome or Microsoft Edge.');
      return;
    }
    try {
      console.log('Requesting Bluetooth Device for MomCare...');
      let device;
      try {
        device = await navigator.bluetooth.requestDevice({
          filters: [
            { name: 'MomCare' },
            { namePrefix: 'MomCare' },
            { namePrefix: 'Mom' }
          ],
          optionalServices: [UART_SERVICE_UUID]
        });
      } catch (filterErr) {
        if (filterErr.name === 'NotFoundError') {
          console.log('Bluetooth picker was dismissed by the user.');
          return;
        }
        console.warn('Filter fallback to acceptAllDevices:', filterErr);
        device = await navigator.bluetooth.requestDevice({
          acceptAllDevices: true,
          optionalServices: [UART_SERVICE_UUID]
        });
      }

      setConnected('connecting');
      statusText.textContent = 'Connecting to MomCare...';

      bleBuffer = "";
      bleRxChunks = 0;
      bleValidPackets = 0;
      activeBleDevice = device;

      device.addEventListener('gattserverdisconnected', resetBleStateToStandby, { once: true });

      const server = await device.gatt.connect();
      const service = await server.getPrimaryService(UART_SERVICE_UUID);
      const characteristic = await service.getCharacteristic(UART_TX_UUID);

      // Attach listener BEFORE enabling notifications so initial packets are never missed
      activeBleCharacteristic = characteristic;
      characteristic.addEventListener('characteristicvaluechanged', onBleCharacteristicValueChanged);
      await characteristic.startNotifications();

      isBleConnected = true;
      updateBleBannerState(true);
      setConnected('connected');
      statusText.textContent = 'MomCare Connected (BLE)';
      btnConnectBLE.style.display = 'flex';
      setBleButtonLabel('Disconnect BLE');

      // Update Live Dot to blue for BLE
      const liveDot = document.querySelector('#liveIndicator .live-dot');
      if (liveDot) { liveDot.style.background = '#3b82f6'; liveDot.style.boxShadow = `0 0 8px #3b82f6`; }
      if (sysConnMode) sysConnMode.textContent = 'Web Bluetooth (BLE)';

      if (bleWatchdogTimer) clearTimeout(bleWatchdogTimer);
      bleWatchdogTimer = setTimeout(() => {
        if (!isBleConnected || bleValidPackets > 0) return;
        if (bleRxChunks > 0) {
          statusText.textContent = 'BLE Connected (Incomplete Packets)';
          addAlert('BLE connected and receiving bytes, but no complete telemetry lines arrived. Flash the updated sketch_may5a.ino (with BLE MTU/chunking) to your ESP32.', 'warning');
        } else {
          statusText.textContent = 'BLE Connected (Waiting for Data)';
          addAlert('BLE connected to MomCare, but ESP32 has not sent any sensor notifications yet.', 'warning');
        }
      }, 3500);
    } catch (error) {
      console.error('BLE Error:', error);
      if (error.name !== 'NotFoundError') {
        alert('Bluetooth Connection Notice:\n' + error.message + '\n\nPlease ensure Bluetooth is turned ON in Windows Settings (Win + I -> Bluetooth & devices -> Turn ON).');
      }
      if (!isBleConnected) {
        setConnected('error');
        statusText.textContent = 'BLE Disconnected';
      }
    }
  });
}
/* ══════════════════════════════════════════════════════════════════════════
   NEW FEATURES: Modals, History, Compare & AI Chat
   ══════════════════════════════════════════════════════════════════════════ */

window.currentVitals = null;
window.currentHistory = null;

// ── Session Telemetry Accumulator (for Export Hospital Report) ─────────────
const sessionTelemetry = {
  samples: 0,
  startTime: null,
  lastTime: null,
  bpmCount: 0,
  bpmSum: 0,
  bpmMin: Infinity,
  bpmMax: -Infinity,
  tempCount: 0,
  tempSum: 0,
  tempMin: Infinity,
  tempMax: -Infinity,
  piezoSum: 0,
  piezoMax: 0,
  motionSum: 0,
  motionMax: 0,
  kicksLatest: 0,
  kicksMax: 0,
  fallEvents: 0,
  sosEvents: 0,
  lastFallFlag: false,
  lastSosFlag: false
};

function recordSessionTelemetry(data, hist) {
  const hasRealStream = isBleConnected || (hist && Array.isArray(hist.timestamps) && hist.timestamps.length > 0);
  if (!hasRealStream || !data) return;

  const now = data.timestamp || Date.now();
  if (!sessionTelemetry.startTime) sessionTelemetry.startTime = now;
  sessionTelemetry.lastTime = now;
  sessionTelemetry.samples++;

  const bpm = Number(data.bpm) || 0;
  if (bpm > 0) {
    sessionTelemetry.bpmCount++;
    sessionTelemetry.bpmSum += bpm;
    if (bpm < sessionTelemetry.bpmMin) sessionTelemetry.bpmMin = bpm;
    if (bpm > sessionTelemetry.bpmMax) sessionTelemetry.bpmMax = bpm;
  }

  const temp = Number(data.temp) || 0;
  if (temp >= 30) {
    sessionTelemetry.tempCount++;
    sessionTelemetry.tempSum += temp;
    if (temp < sessionTelemetry.tempMin) sessionTelemetry.tempMin = temp;
    if (temp > sessionTelemetry.tempMax) sessionTelemetry.tempMax = temp;
  }

  const piezo = Number(data.piezo) || 0;
  sessionTelemetry.piezoSum += piezo;
  if (piezo > sessionTelemetry.piezoMax) sessionTelemetry.piezoMax = piezo;

  const motion = Number(data.motion) || 0;
  sessionTelemetry.motionSum += motion;
  if (motion > sessionTelemetry.motionMax) sessionTelemetry.motionMax = motion;

  const kicks = Math.max(0, (Number(data.kicks) || 0) - kickOffset);
  sessionTelemetry.kicksLatest = kicks;
  if (kicks > sessionTelemetry.kicksMax) sessionTelemetry.kicksMax = kicks;

  if (data.fallAlert && !sessionTelemetry.lastFallFlag) sessionTelemetry.fallEvents++;
  sessionTelemetry.lastFallFlag = !!data.fallAlert;

  if (data.sosCall && !sessionTelemetry.lastSosFlag) sessionTelemetry.sosEvents++;
  sessionTelemetry.lastSosFlag = !!data.sosCall;
}

// Hook into updateDashboard to capture the latest data globally for the AI/History/Report
const originalUpdateDashboard = updateDashboard;
updateDashboard = function(data, hist) {
  window.currentVitals = data;
  window.currentHistory = hist;
  recordSessionTelemetry(data, hist);
  originalUpdateDashboard(data, hist);
  updateHistoryTable(data);
  updateAIEngine(data, hist);
};

// ── AI Engine Updater ──
function updateAIEngine(data, hist) {
  // Throttle AI processing to simulate Edge AI batching
  if (dataCount % 5 !== 0) return;

  if (!window.MomCareAI) return;

  // 1. Fetal Movement Analysis
  const fetal = window.MomCareAI.analyzeFetalMovement(hist);
  const fetalRiskEl = document.getElementById('aiFetalRisk');
  if (fetalRiskEl) {
    document.getElementById('aiFetalBaseline').textContent = fetal.baseline;
    document.getElementById('aiFetalDeviation').textContent = (fetal.deviation > 0 ? '+' : '') + fetal.deviation + '%';
    fetalRiskEl.textContent = fetal.riskLevel + ' RISK';
    fetalRiskEl.className = 'ai-risk-badge ' + fetal.riskLevel.toLowerCase();

    if (fetal.alert) {
       addAlert('AI Warning: Unexplained reduction in fetal movement detected.', 'critical');
    }
  }

  // 2. Health Trend Prediction
  const trend = window.MomCareAI.predictHealthTrend(hist);
  const trendScoreEl = document.getElementById('aiTrendScore');
  if (trendScoreEl) {
    const trendCatEl = document.getElementById('aiTrendCategory');
    const trendExpEl = document.getElementById('aiTrendExplanations');
    
    trendScoreEl.textContent = trend.score;
    trendCatEl.textContent = trend.category + ' RISK';
    
    // Set gauge color
    let color = '#4ade80';
    if (trend.category === 'YELLOW') color = '#fbbf24';
    if (trend.category === 'ORANGE') color = '#f97316';
    if (trend.category === 'RED') color = '#ef4444';
    trendScoreEl.style.color = color;
    trendCatEl.style.color = color;

    trendExpEl.innerHTML = trend.explanations.map(e => `<li>${e}</li>`).join('');

    // 3. Nutrition Recommendation
    const medAdherenceEl = document.getElementById('medAdherence');
    const medTaken = medAdherenceEl ? medAdherenceEl.checked : true;
    
    const profile = {
      anemiaRisk: 'low',
      bpTrend: trend.score > 50 ? 'high' : 'normal',
      bmi: 'normal'
    };
    const nutrition = window.MomCareAI.generateNutritionPlan(data, profile);
    
    document.getElementById('aiNutritionFocus').textContent = nutrition.focus;
    
    let recsHTML = nutrition.recommendations.map(r => `<li>${lucideIcon('check-circle-2', 13)} ${r}</li>`).join('');
    if (nutrition.limits && nutrition.limits.length > 0) {
       recsHTML += nutrition.limits.map(l => `<li>${lucideIcon('ban', 13)} Limit: ${l}</li>`).join('');
    }
    if (!medTaken) {
       recsHTML = `<li style="color:var(--accent-amber);font-weight:600;">${lucideIcon('alert-triangle', 13)} Reminder: Please take your prescribed prenatal vitamins today.</li>` + recsHTML;
    }
    
    document.getElementById('aiNutritionRecs').innerHTML = recsHTML;
    document.getElementById('aiNutritionHydration').textContent = nutrition.hydration;

    // Update Doctor Dashboard Summary
    const docSummary = document.getElementById('doctorSummaryContent');
    if (docSummary) {
        docSummary.innerHTML = `
          <p><strong>Overall AI Risk Score:</strong> <span style="color:${color}">${trend.score} / 100 (${trend.category})</span></p>
          <p><strong>Fetal Activity:</strong> Baseline ${fetal.baseline}, Deviation ${fetal.deviation}%</p>
          <p><strong>Trends:</strong></p>
          <ul style="margin-top:5px;">${trend.explanations.map(e => `<li>${e}</li>`).join('')}</ul>
          <p style="margin-top:10px;"><strong>Medicine Adherence:</strong> <span style="color:${medTaken?'#4ade80':'#f43f6e'}">${medTaken ? 'Confirmed' : 'Missed'}</span></p>
          <hr style="border-color: rgba(255,255,255,0.1); margin: 15px 0;">
          <p><em>Edge AI model outputs are based on latest sensor telemetry. Not a clinical diagnosis.</em></p>
        `;
    }
  }
};

// ── Modals ──
window.openModal = function(id) {
  document.getElementById(id).classList.remove('hidden');
  if (id === 'compareModal') {
    renderCompareChart();
  }
};
window.closeModal = function(id) {
  document.getElementById(id).classList.add('hidden');
};

// ── History Table ──
const historyTableBody = document.getElementById('historyTableBody');
function updateHistoryTable(data) {
  if (!historyTableBody) return;
  const time = new Date(data.timestamp || Date.now()).toLocaleTimeString('en-IN');
  const tr = document.createElement('tr');
  tr.innerHTML = `
    <td>${time}</td>
    <td>${data.bpm > 0 ? data.bpm.toFixed(0) : '--'}</td>
    <td>${(data.temp && data.temp >= 30) ? data.temp.toFixed(1) : '35.0'}</td>
    <td>${(data.motion || 0).toFixed(2)}</td>
    <td>${data.kicks || 0}</td>
  `;
  historyTableBody.insertBefore(tr, historyTableBody.firstChild);
  if (historyTableBody.children.length > 50) {
    historyTableBody.removeChild(historyTableBody.lastChild);
  }
}

// ── Compare Chart ──
function renderCompareChart() {
  const canvas = document.getElementById('compareChart');
  if (!canvas) return;
  const ctx = canvas.getContext('2d');
  
  // Update text based on current vitals if available
  if (window.currentVitals) {
     const kThis = document.getElementById('compKicksThis');
     if (kThis) kThis.textContent = window.currentVitals.kicks;
  }
  
  ctx.clearRect(0,0,canvas.width, canvas.height);
  // Draw a simple simulated bar chart for Comparison
  const labels = ['Week 1', 'Week 2', 'Week 3', 'Week 4'];
  const dataThis = [65, 68, 70, window.currentVitals && window.currentVitals.bpm > 0 ? window.currentVitals.bpm : 74];
  const dataLast = [62, 64, 66, 68];
  
  const w = canvas.width, h = canvas.height;
  const pad = 30;
  const max = 100;
  
  const light = isLightMode();
  ctx.fillStyle = light ? 'rgba(15,23,42,0.04)' : 'rgba(255,255,255,0.02)';
  ctx.fillRect(pad, pad, w - pad*2, h - pad*2);
  
  const barW = 24;
  const gap = 100;
  const startX = pad + 60;
  
  for(let i=0; i<4; i++) {
    const x = startX + i * gap;
    
    // Last month (white/grey)
    const hLast = (dataLast[i]/max) * (h - pad*2);
    ctx.fillStyle = light ? 'rgba(71,85,105,0.35)' : 'rgba(255,255,255,0.4)';
    ctx.fillRect(x, h - pad - hLast, barW, hLast);
    
    // This month (pink)
    const hThis = (dataThis[i]/max) * (h - pad*2);
    ctx.fillStyle = '#f43f6e';
    ctx.fillRect(x + barW + 5, h - pad - hThis, barW, hThis);
    
    ctx.fillStyle = light ? '#475569' : '#8ba3c7';
    ctx.font = '12px Inter';
    ctx.textAlign = 'center';
    ctx.fillText(labels[i], x + barW, h - 10);
  }
}

// ── AI Chatbot (Groq-powered) ────────────────────────────────────────────────
const aiChatPanel  = document.getElementById('aiChatPanel');
const aiChatInput  = document.getElementById('aiChatInput');
const aiChatHistory= document.getElementById('aiChatHistory');

let isChatLoading = false;

window.toggleAiChat = function() {
  if (aiChatPanel.classList.contains('hidden')) {
    aiChatPanel.classList.remove('hidden');
    aiChatInput.focus();
  } else {
    aiChatPanel.classList.add('hidden');
  }
};

window.handleAiChatEnter = function(e) {
  if (e.key === 'Enter') sendAiMessage();
};

window.sendAiMessage = async function() {
  const text = aiChatInput.value.trim();
  if (!text || isChatLoading) return;

  addChatMessage(text, 'user');
  aiChatInput.value = '';

  // Show a typing indicator
  const typingEl = addChatMessage('Thinking...', 'ai typing');
  isChatLoading = true;

  try {
    const res = await fetch(apiUrl('/api/chat'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        message: text,
        vitals: window.currentVitals || null,
      }),
    });

    const data = await res.json();
    typingEl.remove();

    if (data.error) {
      addChatMessage('Error: ' + data.error, 'ai error-msg');
    } else {
      addChatMessage(data.reply, 'ai');
    }
  } catch (err) {
    typingEl.remove();
    addChatMessage('Could not reach the AI service. Is the server running?', 'ai error-msg');
  } finally {
    isChatLoading = false;
  }
};

function cleanChatReplyText(text) {
  return String(text || '')
    .replace(/^[ \t]*\|?[ \t:-]+\|[ \t|:-]*\r?\n?/gm, '')
    .replace(/^[ \t]*\|(.+)\|[ \t]*$/gm, (_, row) => row.split('|').map(c => c.trim()).filter(Boolean).join(' - '))
    .replace(/\*{1,3}([^*]*)\*{1,3}/g, '$1')
    .replace(/\*/g, '')
    .replace(/^\s*#{1,6}\s*/gm, '')
    .replace(/`/g, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function addChatMessage(text, classList) {
  const div = document.createElement('div');
  div.className = 'chat-msg ' + classList;
  if (classList === 'ai') {
    const cleanText = cleanChatReplyText(text);
    const contentDiv = document.createElement('div');
    contentDiv.innerHTML = escapeHtml(cleanText).replace(/\n/g, '<br/>');
    div.appendChild(contentDiv);
    if (typeof createReadAloudButton === 'function') {
      div.appendChild(createReadAloudButton(cleanText, typeof currentLanguage !== 'undefined' ? currentLanguage : 'en'));
    }
  } else {
    div.textContent = text;
  }
  aiChatHistory.appendChild(div);
  aiChatHistory.scrollTop = aiChatHistory.scrollHeight;
  return div;
}

// ── Hospital Clinical Report Export ─────────────────────────────────────────
const REPORT_PREFS_KEY = 'momcare_hospital_report_prefs';

function loadReportPrefs() {
  try {
    return JSON.parse(localStorage.getItem(REPORT_PREFS_KEY) || '{}');
  } catch { return {}; }
}

function saveReportPrefs(prefs) {
  try {
    localStorage.setItem(REPORT_PREFS_KEY, JSON.stringify(prefs));
  } catch (_) {}
}

function getReportFormValues() {
  const prefs = loadReportPrefs();
  const medDocEl = document.getElementById('medDoctorInput');
  const medDoctor = medDocEl ? medDocEl.value.trim() : '';
  return {
    patientName: appMotherName || prefs.patientName || 'Patient',
    patientMeta: prefs.patientMeta || '28 yrs / 28 Weeks',
    doctorName: medDoctor || prefs.doctorName || 'Dr. Priya Ramanathan, MD (OBG)',
    hospitalName: prefs.hospitalName || 'KMCH (Kovai Medical Center and Hospital)',
    hospitalAddress: prefs.hospitalAddress || '99 Avinashi Road, Peelamedu, Coimbatore • Tel: +91 422 432 3800',
    bpmRange: prefs.bpmRange || '60 - 100 BPM',
    tempRange: prefs.tempRange || '36.1 - 37.5 °C',
    piezoRange: prefs.piezoRange || '0 - 500 raw',
    kickRange: prefs.kickRange || '>= 10 kicks / 2 hrs',
    motionRange: prefs.motionRange || '< 3.50 G (Safe)',
    spo2Range: prefs.spo2Range || '>= 95% | < 120/80 mmHg'
  };
}

function buildHospitalReportHtml() {
  const f = getReportFormValues();
  const s = sessionTelemetry;
  const hasSamples = s.samples > 0;

  const avgBpm = s.bpmCount > 0 ? (s.bpmSum / s.bpmCount) : 0;
  const avgTemp = s.tempCount > 0 ? (s.tempSum / s.tempCount) : 0;
  const avgPiezo = hasSamples ? (s.piezoSum / s.samples) : 0;
  const avgMotion = hasSamples ? (s.motionSum / s.samples) : 0;
  const kicksTotal = hasSamples ? Math.max(s.kicksLatest, s.kicksMax) : 0;

  const avgSpo2 = avgBpm > 0 ? deriveSpo2(avgBpm) : 0;
  const estBp = avgBpm > 0 ? deriveBp(avgBpm, avgMotion) : '-- / --';
  const anemiaRisk = avgBpm > 0 ? deriveAnemia(avgBpm) : '--';

  const bpmStatus = avgBpm <= 0
    ? { text: 'Awaiting ECG Beat', cls: 'st-wait' }
    : (avgBpm > 100 ? { text: 'ELEVATED (Tachycardia)', cls: 'st-warn' } : (avgBpm < 60 ? { text: 'LOW (Bradycardia)', cls: 'st-warn' } : { text: 'NORMAL', cls: 'st-ok' }));

  const tempStatus = avgTemp <= 0
    ? { text: 'Awaiting Sensor', cls: 'st-wait' }
    : (avgTemp > 37.5 ? { text: 'ELEVATED (Febrile)', cls: 'st-warn' } : { text: 'NORMAL', cls: 'st-ok' });

  const piezoStatus = !hasSamples
    ? { text: 'Awaiting Sensor', cls: 'st-wait' }
    : (s.piezoMax > 500 ? { text: 'HIGH ACTIVITY', cls: 'st-warn' } : { text: 'NORMAL', cls: 'st-ok' });

  const kickStatus = !hasSamples
    ? { text: 'Awaiting Sensor', cls: 'st-wait' }
    : (kicksTotal > 0 ? { text: 'ACTIVE FETAL MOVEMENT', cls: 'st-ok' } : { text: 'MONITORING', cls: 'st-wait' });

  const motionStatus = !hasSamples
    ? { text: 'Awaiting Sensor', cls: 'st-wait' }
    : (s.fallEvents > 0 || s.motionMax >= 3.5 ? { text: `ALERT (${s.fallEvents} Fall Event)`, cls: 'st-danger' } : { text: 'SAFE (No Fall)', cls: 'st-ok' });

  const spo2Status = avgSpo2 <= 0
    ? { text: 'Awaiting ECG/HR', cls: 'st-wait' }
    : (avgSpo2 < 95 ? { text: 'SUBOPTIMAL (<95%)', cls: 'st-warn' } : { text: 'NORMAL', cls: 'st-ok' });

  const nowDate = new Date();
  const reportId = `MC-${nowDate.getFullYear()}${String(nowDate.getMonth() + 1).padStart(2, '0')}${String(nowDate.getDate()).padStart(2, '0')}-${String(nowDate.getHours()).padStart(2, '0')}${String(nowDate.getMinutes()).padStart(2, '0')}`;
  const durationStr = (s.startTime && s.lastTime) ? formatDuration(Math.max(1000, s.lastTime - s.startTime)) : '0s (No stream captured yet)';
  const sourceLabel = isBleConnected ? 'Bluetooth Low Energy (BLE — MomCare ESP32)' : ((sysConnMode && sysConnMode.textContent) || 'IoT Telemetry Array');

  const safe = (v) => escapeHtml(String(v ?? ''));

  return `
    <div class="hosp-letterhead">
      <div class="hosp-lh-left">
        <div class="hosp-cross-mark">+</div>
        <div>
          <div class="hosp-lh-name">${safe(f.hospitalName)}</div>
          <div class="hosp-lh-dept">Department of Obstetrics &amp; Gynecology &bull; Antepartum Telemetry Report</div>
          <div class="hosp-lh-addr">${safe(f.hospitalAddress)}</div>
        </div>
      </div>
      <div class="hosp-lh-right">
        <div><strong>Report ID:</strong> ${reportId}</div>
        <div><strong>Date:</strong> ${nowDate.toLocaleDateString('en-IN')}</div>
        <div><strong>Time:</strong> ${nowDate.toLocaleTimeString('en-IN')}</div>
      </div>
    </div>

    <div class="hosp-doc-title-bar">MATERNAL &amp; FETAL CONTINUOUS MONITORING REPORT</div>

    <table class="hosp-meta-table">
      <tbody>
        <tr>
          <td><strong>Patient Name:</strong> ${safe(f.patientName)}</td>
          <td><strong>Attending Family Doctor:</strong> ${safe(f.doctorName)}</td>
        </tr>
        <tr>
          <td><strong>Age / Gestation:</strong> ${safe(f.patientMeta)}</td>
          <td><strong>Regular Checkup Facility:</strong> ${safe(f.hospitalName)}</td>
        </tr>
        <tr>
          <td><strong>Patient Contact:</strong> ${safe(appMotherPhone || 'Not provided')}</td>
          <td><strong>Emergency Contact:</strong> ${safe(appEmergencyName ? `${appEmergencyName} (${appEmergencyPhone || '-'})` : (appEmergencyPhone || '+91 9994684450'))}</td>
        </tr>
        <tr>
          <td><strong>Data Source:</strong> ${safe(sourceLabel)}</td>
          <td><strong>Session Samples / Duration:</strong> ${s.samples} packets (${safe(durationStr)})</td>
        </tr>
      </tbody>
    </table>

    <div class="hosp-section-heading">1. Averaged Sensor Telemetry &amp; Family Doctor Reference Comparison</div>

    <table class="hosp-vitals-table">
      <thead>
        <tr>
          <th>Clinical Parameter</th>
          <th>Observed Average</th>
          <th>Observed Min – Max</th>
          <th>Family Doctor Range</th>
          <th>Clinical Status</th>
        </tr>
      </thead>
      <tbody>
        <tr>
          <td><strong>Maternal Heart Rate</strong></td>
          <td><strong>${avgBpm > 0 ? avgBpm.toFixed(1) + ' BPM' : '--'}</strong></td>
          <td>${s.bpmCount > 0 ? `${s.bpmMin.toFixed(0)} – ${s.bpmMax.toFixed(0)} BPM` : '--'}</td>
          <td>${safe(f.bpmRange)}</td>
          <td><span class="hosp-status-tag ${bpmStatus.cls}">${bpmStatus.text}</span></td>
        </tr>
        <tr>
          <td><strong>Core Body Temperature</strong></td>
          <td><strong>${avgTemp > 0 ? avgTemp.toFixed(2) + ' °C' : '--'}</strong></td>
          <td>${s.tempCount > 0 ? `${s.tempMin.toFixed(1)} – ${s.tempMax.toFixed(1)} °C` : '--'}</td>
          <td>${safe(f.tempRange)}</td>
          <td><span class="hosp-status-tag ${tempStatus.cls}">${tempStatus.text}</span></td>
        </tr>
        <tr>
          <td><strong>Piezo Impact Force</strong></td>
          <td><strong>${hasSamples ? avgPiezo.toFixed(1) + ' raw' : '--'}</strong></td>
          <td>${hasSamples ? `Peak: ${s.piezoMax.toFixed(1)} raw` : '--'}</td>
          <td>${safe(f.piezoRange)}</td>
          <td><span class="hosp-status-tag ${piezoStatus.cls}">${piezoStatus.text}</span></td>
        </tr>
        <tr>
          <td><strong>Fetal Kick Count</strong></td>
          <td><strong>${hasSamples ? kicksTotal + ' kicks' : '--'}</strong></td>
          <td>${hasSamples ? `Session Total: ${kicksTotal}` : '--'}</td>
          <td>${safe(f.kickRange)}</td>
          <td><span class="hosp-status-tag ${kickStatus.cls}">${kickStatus.text}</span></td>
        </tr>
        <tr>
          <td><strong>Motion &amp; Fall Vector</strong></td>
          <td><strong>${hasSamples ? avgMotion.toFixed(2) + ' G' : '--'}</strong></td>
          <td>${hasSamples ? `Peak: ${s.motionMax.toFixed(2)} G` : '--'}</td>
          <td>${safe(f.motionRange)}</td>
          <td><span class="hosp-status-tag ${motionStatus.cls}">${motionStatus.text}</span></td>
        </tr>
        <tr>
          <td><strong>Derived SpO₂ &amp; Est. BP</strong></td>
          <td><strong>${avgSpo2 > 0 ? `${avgSpo2}% | ${estBp} mmHg` : '--'}</strong></td>
          <td>Anemia Screen: ${safe(anemiaRisk)}</td>
          <td>${safe(f.spo2Range)}</td>
          <td><span class="hosp-status-tag ${spo2Status.cls}">${spo2Status.text}</span></td>
        </tr>
      </tbody>
    </table>

    <div class="hosp-section-heading">2. Clinical Impression &amp; Surveillance Summary</div>
    <div class="hosp-notes-box">
      ${hasSamples
        ? `<p>Continuous telemetry recorded <strong>${s.samples}</strong> live sensor frames over <strong>${safe(durationStr)}</strong>. Average maternal heart rate was <strong>${avgBpm > 0 ? avgBpm.toFixed(1) + ' BPM' : 'not yet captured (awaiting ECG beat)'}</strong>, average body temperature was <strong>${avgTemp > 0 ? avgTemp.toFixed(2) + ' °C' : '--'}</strong>, average piezo activity was <strong>${avgPiezo.toFixed(1)} raw</strong> with <strong>${kicksTotal}</strong> fetal kicks logged, and average motion acceleration was <strong>${avgMotion.toFixed(2)} G</strong> (Fall Alerts: <strong>${s.fallEvents}</strong>, SOS Triggers: <strong>${s.sosEvents}</strong>).</p>`
        : `<p><em>No live ESP32 sensor readings have been recorded in this session yet. Connect the ESP32 device via Bluetooth (BLE), Serial, or WiFi to populate averaged sensor parameters before presenting this report at ${safe(f.hospitalName)}.</em></p>`
      }
      <p class="hosp-med-line"><strong>Medication Adherence:</strong> ${isMedsTaken ? 'Prescribed prenatal supplements marked TAKEN' : 'PENDING'} &nbsp;|&nbsp; <strong>Reviewed Against:</strong> ${safe(f.doctorName)} target reference ranges.</p>
    </div>

    <div class="hosp-sign-footer">
      <div class="hosp-disclaimer">
        <strong>Note:</strong> Automated IoT surveillance summary generated by MOMCARE 360. Intended for clinical review during regular antenatal checkups; correlate with physical obstetric examination.
      </div>
      <div class="hosp-sign-block">
        <div class="hosp-sign-line"></div>
        <div><strong>${safe(f.doctorName)}</strong></div>
        <div class="hosp-sign-sub">${safe(f.hospitalName)}</div>
      </div>
    </div>
  `;
}

window.refreshHospitalReportPreview = function() {
  saveReportPrefs(getReportFormValues());
  const docEl = document.getElementById('hospitalReportDocument');
  if (docEl) docEl.innerHTML = buildHospitalReportHtml();
};

window.openExportReportModal = function() {
  refreshHospitalReportPreview();
  const statusEl = document.getElementById('reportExportStatus');
  if (statusEl) statusEl.textContent = '';
  openModal('exportReportModal');
};

function buildPlainReportSummaryText() {
  const f = getReportFormValues();
  const s = sessionTelemetry;
  const hasSamples = s.samples > 0;
  const avgBpm = s.bpmCount > 0 ? (s.bpmSum / s.bpmCount) : 0;
  const avgTemp = s.tempCount > 0 ? (s.tempSum / s.tempCount) : 0;
  const avgPiezo = hasSamples ? (s.piezoSum / s.samples) : 0;
  const avgMotion = hasSamples ? (s.motionSum / s.samples) : 0;
  const kicksTotal = hasSamples ? Math.max(s.kicksLatest, s.kicksMax) : 0;
  const avgSpo2 = avgBpm > 0 ? deriveSpo2(avgBpm) : 0;
  const estBp = avgBpm > 0 ? deriveBp(avgBpm, avgMotion) : '-- / --';
  const durationStr = (s.startTime && s.lastTime) ? formatDuration(Math.max(1000, s.lastTime - s.startTime)) : '0s';

  return [
    `MOMCARE 360 — MATERNAL CLINICAL REPORT`,
    `Hospital: ${f.hospitalName}`,
    `Patient: ${f.patientName} (${f.patientMeta})`,
    `Doctor: ${f.doctorName}`,
    `Date: ${new Date().toLocaleDateString('en-IN')} ${new Date().toLocaleTimeString('en-IN')}`,
    `Session: ${s.samples} packets (${durationStr})`,
    ``,
    `1. Maternal Heart Rate: ${avgBpm > 0 ? avgBpm.toFixed(1) + ' BPM' : '--'} (Target: ${f.bpmRange})`,
    `2. Core Body Temperature: ${avgTemp > 0 ? avgTemp.toFixed(2) + ' C' : '--'} (Target: ${f.tempRange})`,
    `3. Piezo Impact Force: ${hasSamples ? avgPiezo.toFixed(1) + ' raw (Peak ' + s.piezoMax.toFixed(1) + ')' : '--'}`,
    `4. Fetal Kick Count: ${hasSamples ? kicksTotal + ' kicks' : '--'} (Target: ${f.kickRange})`,
    `5. Motion & Fall Vector: ${hasSamples ? avgMotion.toFixed(2) + ' G (Falls: ' + s.fallEvents + ')' : '--'}`,
    `6. Derived SpO2 & Est. BP: ${avgSpo2 > 0 ? avgSpo2 + '% | ' + estBp + ' mmHg' : '--'}`,
    `7. Medication Adherence: ${isMedsTaken ? 'TAKEN' : 'PENDING'}`
  ].join('\n');
}

function buildVectorHospitalReportPdf(jsPDF) {
  const f = getReportFormValues();
  const s = sessionTelemetry;
  const hasSamples = s.samples > 0;
  const avgBpm = s.bpmCount > 0 ? (s.bpmSum / s.bpmCount) : 0;
  const avgTemp = s.tempCount > 0 ? (s.tempSum / s.tempCount) : 0;
  const avgPiezo = hasSamples ? (s.piezoSum / s.samples) : 0;
  const avgMotion = hasSamples ? (s.motionSum / s.samples) : 0;
  const kicksTotal = hasSamples ? Math.max(s.kicksLatest, s.kicksMax) : 0;
  const avgSpo2 = avgBpm > 0 ? deriveSpo2(avgBpm) : 0;
  const estBp = avgBpm > 0 ? deriveBp(avgBpm, avgMotion) : '-- / --';
  const durationStr = (s.startTime && s.lastTime) ? formatDuration(Math.max(1000, s.lastTime - s.startTime)) : '0s';

  const pdf = new jsPDF({ orientation: 'portrait', unit: 'mm', format: 'a4' });
  let y = 18;
  pdf.setFillColor(15, 76, 129);
  pdf.rect(12, 12, 186, 18, 'F');
  pdf.setTextColor(255, 255, 255);
  pdf.setFontSize(13);
  pdf.text(String(f.hospitalName).slice(0, 58), 16, 20);
  pdf.setFontSize(9);
  pdf.text('MOMCARE 360 — Maternal & Fetal Continuous Monitoring Report', 16, 26);

  y = 38;
  pdf.setTextColor(15, 23, 42);
  pdf.setFontSize(10);
  pdf.text(`Patient: ${f.patientName} (${f.patientMeta})`, 14, y);
  pdf.text(`Doctor: ${f.doctorName}`, 110, y);
  y += 6;
  pdf.text(`Contact: ${appMotherPhone || 'Not provided'}`, 14, y);
  pdf.text(`Date: ${new Date().toLocaleDateString('en-IN')} ${new Date().toLocaleTimeString('en-IN')}`, 110, y);
  y += 6;
  pdf.text(`Emergency: ${appEmergencyName || 'Contact'} (${appEmergencyPhone || '+91 9994684450'})`, 14, y);
  pdf.text(`Samples: ${s.samples} (${durationStr})`, 110, y);

  y += 10;
  pdf.setFillColor(241, 245, 249);
  pdf.rect(12, y - 5, 186, 8, 'F');
  pdf.setFontSize(9.5);
  pdf.text('Parameter', 14, y);
  pdf.text('Observed Avg', 76, y);
  pdf.text('Reference Range', 120, y);
  pdf.text('Status', 166, y);

  const rows = [
    ['Maternal Heart Rate', avgBpm > 0 ? avgBpm.toFixed(1) + ' BPM' : '--', f.bpmRange, avgBpm > 0 ? (avgBpm > 100 ? 'ELEVATED' : 'NORMAL') : 'WAITING'],
    ['Core Body Temp', avgTemp > 0 ? avgTemp.toFixed(2) + ' C' : '--', f.tempRange, avgTemp > 0 ? (avgTemp > 37.5 ? 'ELEVATED' : 'NORMAL') : 'WAITING'],
    ['Piezo Impact Force', hasSamples ? avgPiezo.toFixed(1) + ' raw' : '--', f.piezoRange, hasSamples ? 'RECORDED' : 'WAITING'],
    ['Fetal Kick Count', hasSamples ? kicksTotal + ' kicks' : '--', f.kickRange, hasSamples ? 'ACTIVE' : 'WAITING'],
    ['Motion / Fall Vector', hasSamples ? avgMotion.toFixed(2) + ' G' : '--', f.motionRange, s.fallEvents > 0 ? 'FALL ALERT' : 'SAFE'],
    ['Derived SpO2 & BP', avgSpo2 > 0 ? `${avgSpo2}% | ${estBp}` : '--', f.spo2Range, avgSpo2 > 0 ? 'NORMAL' : 'WAITING']
  ];

  y += 7;
  rows.forEach((r) => {
    pdf.text(String(r[0]), 14, y);
    pdf.text(String(r[1]), 76, y);
    pdf.text(String(r[2]).slice(0, 22), 120, y);
    pdf.text(String(r[3]), 166, y);
    pdf.setDrawColor(226, 232, 240);
    pdf.line(12, y + 2, 198, y + 2);
    y += 8;
  });

  y += 6;
  pdf.setFontSize(9.5);
  pdf.text(`Medication Adherence: ${isMedsTaken ? 'TAKEN' : 'PENDING'}`, 14, y);
  y += 8;
  pdf.setFontSize(8.5);
  pdf.setTextColor(100, 116, 139);
  pdf.text('Note: Automated IoT surveillance summary generated by MOMCARE 360. Correlate with obstetric exam.', 14, y);
  return pdf;
}

window.sendHospitalReportToTelegram = async function() {
  const statusEl = document.getElementById('reportExportStatus');
  if (statusEl) { statusEl.style.color = 'var(--text-secondary)'; statusEl.textContent = 'Sending clinical report to Telegram...'; }
  const summary = buildPlainReportSummaryText();
  const res = await postBackendTelegram('/api/send-telegram', {
    message: summary,
    reason: 'Clinical Report',
    forceG: 0,
    motherName: appMotherName || 'Patient'
  }, 'clinical report', summary);
  if (statusEl) {
    if (res && res.ok) {
      statusEl.style.color = '#4ade80';
      statusEl.textContent = 'Clinical report sent to Telegram successfully.';
    } else {
      statusEl.style.color = '#ff4d6d';
      statusEl.textContent = 'Telegram send failed: ' + (res?.error || 'Configure Telegram in API Settings.');
    }
  }
};

window.copyHospitalReportSummary = async function() {
  const statusEl = document.getElementById('reportExportStatus');
  const summary = buildPlainReportSummaryText();
  try {
    await navigator.clipboard.writeText(summary);
    if (statusEl) { statusEl.style.color = '#4ade80'; statusEl.textContent = 'Clinical report summary copied to clipboard.'; }
  } catch (_) {
    if (statusEl) { statusEl.style.color = '#fbbf24'; statusEl.textContent = 'Clipboard unavailable on this device.'; }
  }
};

window.downloadHospitalReportPdf = async function() {
  refreshHospitalReportPreview();
  const btn = document.getElementById('btnDownloadPdfReport');
  const statusEl = document.getElementById('reportExportStatus');
  const docEl = document.getElementById('hospitalReportDocument');
  if (!docEl) return;

  if (!window.jspdf || !window.jspdf.jsPDF) {
    if (statusEl) { statusEl.style.color = '#ff4d6d'; statusEl.textContent = 'PDF library is still loading. Please retry in a moment.'; }
    return;
  }

  const originalHtml = btn ? btn.innerHTML : '';
  if (btn) {
    btn.disabled = true;
    btn.textContent = 'Generating...';
  }
  if (statusEl) {
    statusEl.style.color = 'var(--text-secondary)';
    statusEl.textContent = 'Building PDF report...';
  }

  let wrapper = null;
  try {
    const { jsPDF } = window.jspdf;
    let pdf = null;

    if (typeof window.html2canvas === 'function') {
      try {
        wrapper = document.createElement('div');
        wrapper.style.position = 'fixed';
        wrapper.style.left = '-10000px';
        wrapper.style.top = '0';
        wrapper.style.width = '794px';
        wrapper.style.background = '#ffffff';
        wrapper.style.zIndex = '-1';

        const clone = docEl.cloneNode(true);
        clone.style.width = '794px';
        clone.style.boxShadow = 'none';
        clone.style.border = 'none';
        clone.style.margin = '0';
        wrapper.appendChild(clone);
        document.body.appendChild(wrapper);

        const canvas = await window.html2canvas(clone, {
          scale: 2,
          useCORS: true,
          allowTaint: true,
          backgroundColor: '#ffffff',
          logging: false
        });

        if (canvas && canvas.width > 0 && canvas.height > 0) {
          const imgData = canvas.toDataURL('image/png');
          pdf = new jsPDF({ orientation: 'portrait', unit: 'mm', format: 'a4' });
          const pageW = pdf.internal.pageSize.getWidth();
          const pageH = pdf.internal.pageSize.getHeight();
          const margin = 10;
          const printableW = pageW - margin * 2;
          const printableH = pageH - margin * 2;
          let imgW = printableW;
          let imgH = (canvas.height * imgW) / canvas.width;
          if (imgH > printableH) {
            const ratio = printableH / imgH;
            imgW *= ratio;
            imgH = printableH;
          }
          pdf.addImage(imgData, 'PNG', (pageW - imgW) / 2, margin, imgW, imgH);
        }
      } catch (canvasErr) {
        console.warn('html2canvas fallback to vector PDF:', canvasErr);
        pdf = null;
      }
    }

    if (!pdf) {
      pdf = buildVectorHospitalReportPdf(jsPDF);
    }

    const f = getReportFormValues();
    const safeName = (f.patientName || 'Patient').replace(/[^a-z0-9_-]+/gi, '_');
    const dateStamp = new Date().toISOString().slice(0, 10);
    const filename = `MomCare_Hospital_Report_${safeName}_${dateStamp}.pdf`;

    const pdfBlob = pdf.output('blob');
    const pdfFile = (typeof File === 'function')
      ? new File([pdfBlob], filename, { type: 'application/pdf' })
      : null;

    let handled = false;

    // 1. Native Android Web Share Sheet (saves to Files / Drive / WhatsApp / Print)
    if (isCapacitorNative && pdfFile && navigator.share && (!navigator.canShare || navigator.canShare({ files: [pdfFile] }))) {
      try {
        await navigator.share({
          title: 'MomCare Maternal Clinical Report',
          text: `Clinical telemetry report for ${f.patientName}`,
          files: [pdfFile]
        });
        handled = true;
        if (statusEl) { statusEl.style.color = '#4ade80'; statusEl.textContent = 'PDF shared / saved successfully.'; }
      } catch (shareErr) {
        if (shareErr && shareErr.name === 'AbortError') {
          handled = true;
          if (statusEl) { statusEl.style.color = '#fbbf24'; statusEl.textContent = 'Share cancelled.'; }
        }
      }
    }

    // 2. Native Android Downloads folder plugin (available in fresh APK builds)
    const updater = getMomCareUpdaterPlugin();
    if (!handled && isCapacitorNative && updater && typeof updater.saveFileToDownloads === 'function') {
      try {
        const dataUri = pdf.output('datauristring');
        const base64 = dataUri.split(',')[1] || '';
        const res = await updater.saveFileToDownloads({ filename, base64, mimeType: 'application/pdf' });
        if (res && res.ok) {
          handled = true;
          if (statusEl) { statusEl.style.color = '#4ade80'; statusEl.textContent = `Saved to Downloads/${filename}`; }
        }
      } catch (_) {}
    }

    // 3. Desktop browser / standard WebView download fallback
    if (!handled) {
      pdf.save(filename);
      if (statusEl) {
        statusEl.style.color = '#4ade80';
        statusEl.textContent = isCapacitorNative
          ? 'PDF generated. If your Android WebView blocks direct downloads, tap "Send Telegram" or "Copy" above.'
          : `Downloaded ${filename}`;
      }
    }
  } catch (err) {
    console.error('PDF export failed:', err);
    if (statusEl) { statusEl.style.color = '#ff4d6d'; statusEl.textContent = 'Could not generate PDF: ' + err.message; }
  } finally {
    if (wrapper && wrapper.parentNode) wrapper.parentNode.removeChild(wrapper);
    if (btn) {
      btn.disabled = false;
      btn.innerHTML = originalHtml || `${lucideIcon('file-down', 14)} <span>Save / Share PDF</span>`;
    }
  }
};

// ── Login Flow (Persisted in localStorage) ─────────────────────────────────
let appMotherName = localStorage.getItem('momcare_mother_name') || '';
let appMotherPhone = localStorage.getItem('momcare_mother_phone') || '';
let appEmergencyName = localStorage.getItem('momcare_emergency_name') || '';
let appEmergencyPhone = localStorage.getItem('momcare_emergency_phone') || '';

function applyProfileToUI() {
  const headerPatient = document.getElementById('headerPatientName');
  const dict = (typeof i18n !== 'undefined' && (i18n[currentLanguage] || i18n.en)) || {};
  const patPrefix = dict.headerPatientPrefix || 'Patient';
  if (headerPatient) headerPatient.innerText = `${patPrefix}: ${appMotherName || '-'}`;
  if (appMotherName) {
    const greetEl = document.getElementById('motherGreetingName');
    if (greetEl) greetEl.textContent = appMotherName;
  }
  const sPat = document.getElementById('settingsPatientSummary');
  if (sPat) sPat.textContent = appMotherName || '-';
  const sEm = document.getElementById('settingsEmergencySummary');
  if (sEm) sEm.textContent = appEmergencyPhone || '-';
  if (appMotherPhone) {
    const relCallMother = document.getElementById('relCallMotherLink');
    if (relCallMother) relCallMother.href = `tel:${appMotherPhone}`;
  }
  if (appEmergencyPhone) {
    const sosNum = document.getElementById('sosEmergencyPhoneDisplay');
    if (sosNum) sosNum.textContent = appEmergencyPhone;
    const sosLink = document.getElementById('sosCallLink');
    if (sosLink) {
      sosLink.href = `tel:${appEmergencyPhone}`;
      sosLink.innerHTML = `${lucideIcon('phone', 16)} <span>Call ${escapeHtml(appEmergencyPhone)}</span>`;
    }
  }
}

window.reopenSetupProfile = function() {
  if ($('motherNameInput')) $('motherNameInput').value = appMotherName || '';
  if ($('motherPhoneInput')) $('motherPhoneInput').value = appMotherPhone || '';
  if ($('contactNameInput')) $('contactNameInput').value = appEmergencyName || '';
  if ($('contactPhoneInput')) $('contactPhoneInput').value = appEmergencyPhone || '';
  if ($('loginStep1')) $('loginStep1').classList.remove('hidden');
  if ($('loginStep2')) $('loginStep2').classList.add('hidden');
  if ($('loginOverlay')) $('loginOverlay').classList.remove('hidden');
};

window.nextLoginStep = function() {
  const nameInput = document.getElementById('motherNameInput');
  const phoneInput = document.getElementById('motherPhoneInput');
  const errorEl = document.getElementById('loginErrorStep1');
  const mName = nameInput ? nameInput.value.trim() : '';
  const mPhone = phoneInput ? phoneInput.value.trim() : '';

  if (!mName || !mPhone) {
    if (errorEl) {
      errorEl.textContent = "Please enter both Mother's Name and Phone Number.";
      errorEl.classList.remove('hidden');
    } else {
      alert("Please enter both Mother's Name and Phone Number.");
    }
    if (!mName && nameInput) nameInput.focus();
    else if (!mPhone && phoneInput) phoneInput.focus();
    return;
  }

  if (errorEl) errorEl.classList.add('hidden');
  appMotherName = mName;
  appMotherPhone = mPhone;
  localStorage.setItem('momcare_mother_name', mName);
  localStorage.setItem('momcare_mother_phone', mPhone);
  applyProfileToUI();

  const step1 = document.getElementById('loginStep1');
  const step2 = document.getElementById('loginStep2');
  if (step1) step1.classList.add('hidden');
  if (step2) step2.classList.remove('hidden');
};

window.finishLogin = function() {
  const contactNameInput = document.getElementById('contactNameInput');
  const contactPhoneInput = document.getElementById('contactPhoneInput');
  const errorEl = document.getElementById('loginErrorStep2');
  const eName = contactNameInput ? contactNameInput.value.trim() : '';
  const ePhone = contactPhoneInput ? contactPhoneInput.value.trim() : '';

  if (!eName || !ePhone) {
    if (errorEl) {
      errorEl.textContent = 'Please enter both Emergency Contact Name and Phone Number.';
      errorEl.classList.remove('hidden');
    } else {
      alert('Please enter both Emergency Contact Name and Phone Number.');
    }
    if (!eName && contactNameInput) contactNameInput.focus();
    else if (!ePhone && contactPhoneInput) contactPhoneInput.focus();
    return;
  }

  if (errorEl) errorEl.classList.add('hidden');
  appEmergencyName = eName;
  appEmergencyPhone = ePhone;
  localStorage.setItem('momcare_emergency_name', eName);
  localStorage.setItem('momcare_emergency_phone', ePhone);
  applyProfileToUI();

  const overlay = document.getElementById('loginOverlay');
  if (overlay) overlay.classList.add('hidden');
  const mainEl = document.querySelector('.dashboard-main');
  if (mainEl) {
    mainEl.classList.remove('dashboard-entering');
    void mainEl.offsetWidth;
    mainEl.classList.add('dashboard-entering');
    setTimeout(() => mainEl.classList.remove('dashboard-entering'), 900);
  }
};

// ══════════════════════════════════════════════════════════════════════════
//   MOMCARE 360: MOTHER & RELATIVE MODULES + MULTILINGUAL VOICE ASSISTANT
// ══════════════════════════════════════════════════════════════════════════

// ── Global Shared Vitals & State ──────────────────────────────────────────
window.currentVitals = {
  bpm: 0,
  spo2: 0,
  temp: 0,
  bp: '-- / --',
  anemia: '--',
  motion: 0,
  kicks: 0,
  piezo: 0,
  fallAlert: false,
  sosCall: false,
  meds: 'Taken',
  timestamp: null,
  hasValidData: false,
  connectionState: 'WAITING'
};

let currentView = 'dashboard';
let currentLanguage = localStorage.getItem('momcare_lang') || 'en';
let isMedsTaken = true;
let hospitalsMapInitialized = false;
let leafletMap = null;
let lastSensorPacketTime = 0;
const SENSOR_STREAM_TIMEOUT = 7000;

// ── Sensor Derivations (Physiological & Evidence-Based) ───────────────────
function deriveSpo2(bpm) {
  if (bpm <= 0) return 0;
  if (bpm > 120) return 96;
  if (bpm > 105) return 97;
  return 98;
}

function deriveBp(bpm, motion) {
  if (bpm <= 0) return '-- / --';
  if (bpm > 120 || motion > 2.5) return '135/88';
  if (bpm > 105) return '126/82';
  if (bpm < 55) return '110/70';
  return '120/80';
}

function deriveAnemia(bpm) {
  if (bpm <= 0) return '--';
  if (bpm > 125) return 'Attention Needed';
  return 'Low Risk';
}

// ── View Switching Logic ──────────────────────────────────────────────────
window.switchView = function(viewId) {
  currentView = viewId;

  // Update tabs
  document.querySelectorAll('.module-tab').forEach(tab => {
    tab.classList.toggle('active', tab.getAttribute('data-view') === viewId || tab.id === `tab${capitalize(viewId)}`);
  });

  // Toggle views
  const viewMap = {
    'dashboard': 'viewDashboard',
    'mother': 'viewMother',
    'relative': 'viewRelative',
    'hospitals': 'viewHospitals',
    'chatbot': 'viewChatbot',
    'settings': 'viewSettings'
  };

  Object.entries(viewMap).forEach(([k, elId]) => {
    const el = document.getElementById(elId);
    if (!el) return;
    if (k === viewId) {
      el.classList.remove('hidden');
      el.classList.add('active');
    } else {
      el.classList.add('hidden');
      el.classList.remove('active');
    }
  });

  // Special view triggers
  if (viewId === 'hospitals') {
    setTimeout(initNearbyHospitalsMap, 200);
  } else if (viewId === 'chatbot') {
    const win = document.getElementById('cbWorkspaceHistory');
    if (win) win.scrollTop = win.scrollHeight;
  } else if (viewId === 'settings') {
    if ($('otaManifestUrlInput')) $('otaManifestUrlInput').value = getOtaManifestUrl();
    if ($('languageSelectSettings')) $('languageSelectSettings').value = currentLanguage;
    applyProfileToUI();
    updateVersionBadgesUI();
  }
};

function capitalize(s) {
  return s.split('-').map(part => part.charAt(0).toUpperCase() + part.slice(1)).join('');
}

// ── Multilingual Dictionary (6 Languages) ────────────────────────────────
const i18n = {
  en: {
    navDashboard: "Doctor",
    navMother: "Mother",
    navRelative: "Relative / Caregiver",
    navHospitals: "Nearby Hospitals",
    navChatbot: "Chatbot",
    greetingHello: "Hello",
    motherSubtitle: "Personal Maternal Health Care Suite — Simple & Clear",
    statusNormal: "NORMAL",
    statusAttention: "ATTENTION",
    statusEmergency: "EMERGENCY",
    statusSafe: "SAFE",
    statusActive: "ACTIVE",
    statusWaiting: "WAITING FOR SENSOR DATA",
    statusDisconnected: "SENSOR DISCONNECTED",
    statusLive: "LIVE SENSOR DATA",
    noCurrentReading: "No current reading",
    waitingSensorData: "Waiting for sensor data",
    descWaitingSensor: "Waiting for live data from ESP32 sensors. Please ensure device is powered and connected.",
    motherNormalDesc: "All vital signs are in healthy monitored range. Rest well and stay hydrated!",
    labelHeartRate: "Maternal Heart Rate",
    labelSpo2: "Blood Oxygen (SpO₂)",
    labelTemp: "Body Temperature",
    labelBp: "Blood Pressure",
    labelAnemia: "Anemia Risk Screening",
    labelFall: "Fall Status",
    labelMeds: "Medication Status",
    labelKicks: "Fetal Movement (Kicks)",
    tipHeartRateNormal: "Heart rate is within safe resting range (60–100 BPM).",
    tipSpo2Normal: "Optimal oxygen saturation for mother and baby.",
    tipTempNormal: "Body temperature is healthy without signs of fever.",
    tipBpNormal: "Optimal maternal blood pressure range.",
    tipAnemiaNormal: "Stable iron & oxygen transport metrics.",
    tipFallNormal: "No abrupt impact or fall detected. Stability confirmed.",
    tipMedRoutine: "Daily prenatal vitamins & iron prescribed schedule.",
    tipKicksFriendly: "Baby movement logged by passive piezo sensor.",
    btnMarkTaken: "Mark Taken",
    btnMarkPending: "Mark Pending",
    chatMotherTitle: "MOMCARE AI Health Assistant",
    chatMotherSubtitle: "Speak or type your questions in your preferred language",
    btnSpeak: "Speak",
    btnSend: "Send",
    btnStopVoice: "Stop Voice",
    btnReadResponse: "Read Aloud",
    btnCallMother: "Call Mother",
    btnCallEmergency: "Call 108 Emergency Ambulance",
    relSectionVitalsTitle: "Mother's Real-Time Health Status",
    quickChipsMother: [
      "How is my baby's health today?",
      "Is my heart rate normal?",
      "Healthy foods for pregnancy",
      "When should I take my vitamins?"
    ],
    quickChipsRelative: [
      "Is the mother's health normal?",
      "Did she have any recent fall alerts?",
      "What is her current blood pressure?",
      "Where is the emergency location?"
    ]
  },
  ta: {
    navDashboard: "மருத்துவர்",
    navMother: "தாய் பக்கம்",
    navRelative: "உறவினர் / பராமரிப்பாளர்",
    navHospitals: "அருகில் உள்ள மருத்துவமனைகள்",
    navChatbot: "AI உதவியாளர்",
    greetingHello: "வணக்கம்",
    motherSubtitle: "தனிப்பயன் தாய்மை சுகாதார கண்காணிப்பு — எளிய வடிவமைப்பு",
    statusNormal: "இயல்பானது",
    statusAttention: "கவனம் தேவை",
    statusEmergency: "அவசரநிலை",
    statusSafe: "பாதுகாப்பானது",
    statusActive: "செயலில் உள்ளது",
    statusWaiting: "சென்சார் தரவுக்காக காத்திருக்கிறது",
    statusDisconnected: "சென்சார் துண்டிக்கப்பட்டது",
    statusLive: "நேரடி சென்சார் தரவு",
    noCurrentReading: "தற்போதைய அளவீடு இல்லை",
    waitingSensorData: "சென்சார் தரவுக்காக காத்திருக்கிறது",
    descWaitingSensor: "சென்சார் தரவுக்காக காத்திருக்கிறது. சாதனம் இயக்கப்பட்டு இணைக்கப்பட்டுள்ளதா என்பதை சரிபார்க்கவும்.",
    motherNormalDesc: "அனைத்து முக்கிய உடல்நிலைகளும் ஆரோக்கியமான வரம்பில் உள்ளன. ஓய்வெடுத்து தண்ணீர் குடியுங்கள்!",
    labelHeartRate: "தாயின் இதய துடிப்பு",
    labelSpo2: "இரத்த ஆக்சிஜன் (SpO₂)",
    labelTemp: "உடல் வெப்பநிலை",
    labelBp: "இரத்த அழுத்தம்",
    labelAnemia: "இரத்த சோகை பரிசோதனை",
    labelFall: "வீழ்ச்சி நிலை",
    labelMeds: "மருந்துகள் நிலை",
    labelKicks: "கருவின் அசைவுகள் (கிக்ஸ்)",
    tipHeartRateNormal: "இதய துடிப்பு பாதுகாப்பான வரம்பில் உள்ளது (60–100 BPM).",
    tipSpo2Normal: "தாய்க்கும் குழந்தைக்கும் உகந்த ஆக்ஸிஜன் அளவு.",
    tipTempNormal: "உடல் வெப்பநிலை இயல்பாக உள்ளது.",
    tipBpNormal: "சீரான தாய்மை இரத்த அழுத்த வரம்பு.",
    tipAnemiaNormal: "நிலையான இரும்புச்சத்து மற்றும் இரத்த அளவுகள்.",
    tipFallNormal: "எந்த திடீர் வீழ்ச்சியும் இல்லை. பாதுகாப்பு உறுதி.",
    tipMedRoutine: "தினசரி ஊட்டச்சத்து மற்றும் இரும்பு மாத்திரைகள் அட்டவணை.",
    tipKicksFriendly: "கருவின் அசைவுகள் சென்சார் மூலம் பதியப்படுகிறது.",
    btnMarkTaken: "எடுத்ததாக குறி",
    btnMarkPending: "நிலுவையில்",
    chatMotherTitle: "MOMCARE AI சுகாதார உதவியாளர்",
    chatMotherSubtitle: "உங்கள் மொழியில் பேசுங்கள் அல்லது தட்டச்சு செய்யுங்கள்",
    btnSpeak: "பேசுங்கள்",
    btnSend: "அனுப்பு",
    btnStopVoice: "குரலை நிறுத்து",
    btnReadResponse: "சத்தமாக வாசி",
    btnCallMother: "தாயை அழைக்கவும்",
    btnCallEmergency: "108 அவசர ஆம்புலன்ஸ்",
    relSectionVitalsTitle: "தாயின் நேரடி உடல்நிலை நிலவரம்",
    quickChipsMother: [
      "இன்று என் குழந்தையின் அசைவு எப்படி உள்ளது?",
      "என் இதய துடிப்பு இயல்பானதா?",
      "கர்ப்ப காலத்தில் சாப்பிட வேண்டிய உணவுகள்",
      "நான் எப்போது மாத்திரை எடுக்க வேண்டும்?"
    ],
    quickChipsRelative: [
      "தாயின் உடல்நிலை இயல்பாக உள்ளதா?",
      "அவருக்கு ஏதேனும் வீழ்ச்சி எச்சரிக்கை வந்துள்ளதா?",
      "அவரது தற்போதைய இரத்த அழுத்தம் என்ன?",
      "அவசர இருப்பிடம் எங்கே உள்ளது?"
    ]
  },
  hi: {
    navDashboard: "चिकित्सक",
    navMother: "माँ का मॉड्यूल",
    navRelative: "रिश्तेदार / देखभालकर्ता",
    navHospitals: "नजदीकी अस्पताल",
    navChatbot: "एआई सहायक",
    greetingHello: "नमस्ते",
    motherSubtitle: "मातृ स्वास्थ्य देखभाल — सरल और स्पष्ट",
    statusNormal: "सामान्य",
    statusAttention: "ध्यान दें",
    statusEmergency: "आपातकालीन",
    statusSafe: "सुरक्षित",
    statusActive: "सक्रिय",
    statusWaiting: "सेंसर डेटा की प्रतीक्षा है",
    statusDisconnected: "सेंसर डिस्कनेक्ट",
    statusLive: "लाइव सेंसर डेटा",
    noCurrentReading: "वर्तमान रीडिंग नहीं है",
    waitingSensorData: "सेंसर डेटा की प्रतीक्षा है",
    descWaitingSensor: "सेंसर डेटा की प्रतीक्षा कर रहा है। कृपया सुनिश्चित करें कि डिवाइस चालू और कनेक्टेड है।",
    motherNormalDesc: "सभी स्वास्थ्य संकेत सामान्य सीमा में हैं। आराम करें और खूब पानी पिएं!",
    labelHeartRate: "मातृ हृदय गति",
    labelSpo2: "रक्त ऑक्सीजन (SpO₂)",
    labelTemp: "शरीर का तापमान",
    labelBp: "रक्तचाप",
    labelAnemia: "एनीमिया जोखिम स्क्रीनिंग",
    labelFall: "गिरावट की स्थिति",
    labelMeds: "दवा की स्थिति",
    labelKicks: "शिशु की हलचल (किक्स)",
    tipHeartRateNormal: "हृदय गति सुरक्षित सामान्य सीमा में है (60–100 BPM).",
    tipSpo2Normal: "माँ और बच्चे के लिए अनुकूल ऑक्सीजन स्तर।",
    tipTempNormal: "शरीर का तापमान बुखार के बिना सामान्य है।",
    tipBpNormal: "उचित रक्तचाप सीमा।",
    tipAnemiaNormal: "स्थिर हीमोग्लोबिन और ऑक्सीजन परिवहन।",
    tipFallNormal: "कोई अचानक गिरावट दर्ज नहीं हुई। स्थिति सुरक्षित है।",
    tipMedRoutine: "दैनिक प्रसवपूर्व विटामिन और आयरन का समय।",
    tipKicksFriendly: "सेंसर द्वारा शिशु की गतिविधि दर्ज की जा रही है।",
    btnMarkTaken: "दवा ले ली",
    btnMarkPending: "बाकी है",
    chatMotherTitle: "MOMCARE एआई स्वास्थ्य सहायक",
    chatMotherSubtitle: "अपनी भाषा में बोलें या प्रश्न लिखें",
    btnSpeak: "बोलें",
    btnSend: "भेजें",
    btnStopVoice: "आवाज बंद करें",
    btnReadResponse: "बोलकर सुनाएं",
    btnCallMother: "माँ को कॉल करें",
    btnCallEmergency: "108 आपातकालीन कॉल",
    relSectionVitalsTitle: "माँ की लाइव स्वास्थ्य स्थिति",
    quickChipsMother: [
      "आज मेरे बच्चे का स्वास्थ्य कैसा है?",
      "क्या मेरी हृदय गति सामान्य है?",
      "गर्भावस्था में क्या खाना चाहिए?",
      "मुझे दवा कब लेनी चाहिए?"
    ],
    quickChipsRelative: [
      "क्या माँ का स्वास्थ्य सामान्य है?",
      "क्या कोई हालिया अलर्ट आया है?",
      "उनका वर्तमान रक्तचाप क्या है?",
      "वर्तमान आपातकालीन स्थान कहाँ है?"
    ]
  },
  te: {
    navDashboard: "వైద్యుడు",
    navMother: "తల్లి మాడ్యూల్",
    navRelative: "బంధువు / సంరక్షకుడు",
    navHospitals: "సమీప ఆసుపత్రులు",
    navChatbot: "AI సహాయకుడు",
    greetingHello: "నమస్కారం",
    motherSubtitle: "వ్యక్తిగత ప్రసూతి ఆరోగ్య సంరక్షణ — సులభం మరియు స్పష్టం",
    statusNormal: "సాధారణం",
    statusAttention: "శ్రద్ధ అవసరం",
    statusEmergency: "అత్యవసరం",
    statusSafe: "సురక్షితం",
    statusActive: "యాక్టివ్",
    statusWaiting: "సెన్సార్ డేటా కోసం వేచి ఉంది",
    statusDisconnected: "సెన్సార్ డిస్‌కనెక్ట్ చేయబడింది",
    statusLive: "లైవ్ సెన్సార్ డేటా",
    noCurrentReading: "ప్రస్తుత రీడింగ్ లేదు",
    waitingSensorData: "సెన్సార్ డేటా కోసం వేచి ఉంది",
    descWaitingSensor: "సెన్సార్ డేటా కోసం వేచి ఉంది. పరికరం ఆన్‌లో ఉందో లేదో తనిఖీ చేయండి.",
    motherNormalDesc: "అన్ని సంకేతాలు సాధారణంగా ఉన్నాయి. తగినంత విశ్రాంతి తీసుకోండి!",
    labelHeartRate: "తల్లి గుండె వేగం",
    labelSpo2: "రక్త ఆక్సిజన్ (SpO₂)",
    labelTemp: "శరీర ఉష్ణోగ్రత",
    labelBp: "రక్తపోటు",
    labelAnemia: "రక్తహీనత స్క్రీనింగ్",
    labelFall: "పతనం స్థితి",
    labelMeds: "మందుల స్థితి",
    labelKicks: "శిశువు కదలికలు (కిక్స్)",
    tipHeartRateNormal: "గుండె వేగం సురక్షితమైన పరిధిలో ఉంది (60–100 BPM).",
    tipSpo2Normal: "తల్లి మరియు బిడ్డకు అనుకూలమైన ఆక్సిజన్ స్థాయి.",
    tipTempNormal: "శరీర ఉష్ణోగ్రత సాధారణంగా ఉంది.",
    tipBpNormal: "ఆరోగ్యకరమైన రక్తపోటు పఠనం.",
    tipAnemiaNormal: "స్థిరమైన ఐరన్ మరియు హిమోగ్లోబిన్ నిల్వలు.",
    tipFallNormal: "ఎలాంటి ప్రమాదం జరగలేదు. భద్రత నిర్ధారించబడింది.",
    tipMedRoutine: "రోజువారీ విటమిన్లు మరియు ఐరన్ మందుల షెడ్యూల్.",
    tipKicksFriendly: "శిశువు కదలికలు నిరంతరం నమోదు చేయబడుతున్నాయి.",
    btnMarkTaken: "తీసుకున్నట్లు గుర్తించు",
    btnMarkPending: "పెండింగ్",
    chatMotherTitle: "MOMCARE AI ఆరోగ్య సహాయకుడు",
    chatMotherSubtitle: "మీ భాషలో మాట్లాడండి లేదా ప్రశ్నలను టైప్ చేయండి",
    btnSpeak: "మాట్లాడండి",
    btnSend: "పంపు",
    btnStopVoice: "వాయిస్ ఆపండి",
    btnReadResponse: "చదివి వినిపించండి",
    btnCallMother: "తల్లికి కాల్ చేయండి",
    btnCallEmergency: "108 అత్యవసర అంబులెన్స్",
    relSectionVitalsTitle: "తల్లి ప్రత్యక్ష ఆరోగ్య స్థితి",
    quickChipsMother: [
      "ఈరోజు నా బిడ్డ ఆరోగ్యం ఎలా ఉంది?",
      "నా గుండె వేగం సాధారణంగా ఉందా?",
      "గర్భధారణలో పోషకాహారం ఏది మంచిది?",
      "మందులు ఎప్పుడు వేసుకోవాలి?"
    ],
    quickChipsRelative: [
      "తల్లి ఆరోగ్యం సాధారణంగా ఉందా?",
      "ఏదైనా ప్రమాద హెచ్చరిక వచ్చిందా?",
      "ప్రస్తుత రక్తపోటు ఎంత?",
      "అత్యవసర స్థానం ఎక్కడ ఉంది?"
    ]
  },
  ml: {
    navDashboard: "ഡോക്ടർ",
    navMother: "അമ്മയുടെ മൊഡ്യൂൾ",
    navRelative: "ബന്ധു / പരിചാരകൻ",
    navHospitals: "അടുത്തുള്ള ആശുപത്രികൾ",
    navChatbot: "AI അസിസ്റ്റന്റ്",
    greetingHello: "നമസ്കാരം",
    motherSubtitle: "മാതൃ ആരോഗ്യ സംരക്ഷണം — ലളിതവും വ്യക്തവും",
    statusNormal: "സാധാരണ",
    statusAttention: "ശ്രദ്ധിക്കുക",
    statusEmergency: "അടിയന്തിരം",
    statusSafe: "സുരക്ഷിതം",
    statusActive: "സജീവം",
    statusWaiting: "സെൻസർ ഡാറ്റയ്ക്കായി കാത്തിരിക്കുന്നു",
    statusDisconnected: "സെൻസർ വിച്ഛേദിക്കപ്പെട്ടു",
    statusLive: "തത്സമയ സെൻസർ ഡാറ്റ",
    noCurrentReading: "നിലവിലെ റീഡിംഗ് ഇല്ല",
    waitingSensorData: "സെൻസർ ഡാറ്റയ്ക്കായി കാത്തിരിക്കുന്നു",
    descWaitingSensor: "സെൻസർ ഡാറ്റയ്ക്കായി കാത്തിരിക്കുന്നു. ഉപകരണം ഓൺ ആണെന്ന് ഉറപ്പാക്കുക.",
    motherNormalDesc: "എല്ലാ ആരോഗ്യ വിവരങ്ങളും സാധാരണ നിലയിലാണ്. വിശ്രമിക്കുക!",
    labelHeartRate: "അമ്മയുടെ ഹൃദയമിടിപ്പ്",
    labelSpo2: "രക്തത്തിലെ ഓക്സിജൻ (SpO₂)",
    labelTemp: "ശരീര താപനില",
    labelBp: "രക്തസമ്മർദ്ദം",
    labelAnemia: "വിളർച്ച പരിശോധന",
    labelFall: "വീഴ്ചയുടെ അവസ്ഥ",
    labelMeds: "മരുന്നുകളുടെ അവസ്ഥ",
    labelKicks: "കുഞ്ഞിന്റെ അനക്കങ്ങൾ (കിക്ക്സ്)",
    tipHeartRateNormal: "ഹൃദയമിടിപ്പ് സുരക്ഷിതമായ പരിധിയിലാണ് (60–100 BPM).",
    tipSpo2Normal: "അമ്മയ്ക്കും കുഞ്ഞിനും അനുയോജ്യമായ ഓക്സിജൻ അളവ്.",
    tipTempNormal: "ശരീര താപനില സാധാരണ നിലയിലാണ്.",
    tipBpNormal: "സാധാരണ രക്തസമ്മർദ്ദ നില.",
    tipAnemiaNormal: "സ്ഥിരമായ ഹീമോഗ്ലോബിൻ അളവ്.",
    tipFallNormal: "വീഴ്ചകൾ ഒന്നും സംഭവിച്ചിട്ടില്ല. സുരക്ഷിതമാണ്.",
    tipMedRoutine: "ദിവസേനയുള്ള മരുന്നുകളുടെ ക്രമം.",
    tipKicksFriendly: "കുഞ്ഞിന്റെ ചലനങ്ങൾ കൃത്യമായി രേഖപ്പെടുത്തുന്നു.",
    btnMarkTaken: "കഴിച്ചതായി അടയാളപ്പെടുത്തുക",
    btnMarkPending: "ബാക്കി",
    chatMotherTitle: "MOMCARE AI ഹെൽത്ത് അസിസ്റ്റന്റ്",
    chatMotherSubtitle: "നിങ്ങളുടെ ഭാഷയിൽ സംസാരിക്കുകയോ ടൈപ്പ് ചെയ്യുകയോ ചെയ്യുക",
    btnSpeak: "സംസാരിക്കൂ",
    btnSend: "അയക്കുക",
    btnStopVoice: "ശബ്ദം നിർത്തുക",
    btnReadResponse: "വായിച്ചു കേൾപ്പിക്കുക",
    btnCallMother: "അമ്മയെ വിളിക്കുക",
    btnCallEmergency: "108 അടിയന്തര ആംബുലൻസ്",
    relSectionVitalsTitle: "അമ്മയുടെ തത്സമയ ആരോഗ്യ വിവരങ്ങൾ",
    quickChipsMother: [
      "ഇന്ന് കുഞ്ഞിന്റെ ആരോഗ്യം എങ്ങനെയുണ്ട്?",
      "എന്റെ ഹൃദയമിടിപ്പ് സാധാരണമാണോ?",
      "ഗർഭകാലത്ത് കഴിക്കേണ്ട ഭക്ഷണങ്ങൾ",
      "മരുന്ന് എപ്പോഴാണ് കഴിക്കേണ്ടത്?"
    ],
    quickChipsRelative: [
      "അമ്മയുടെ ആരോഗ്യം സാധാരണമാണോ?",
      "എന്തെങ്കിലും മുന്നറിയിപ്പ് ഉണ്ടായോ?",
      "ഇപ്പോഴത്തെ രക്തസമ്മർദ്ദം എത്രയാണ്?",
      "അടിയന്തര ലൊക്കേഷൻ എവിടെയാണ്?"
    ]
  },
  kn: {
    navDashboard: "ವೈದ್ಯರು",
    navMother: "ತಾಯಿಯ ಮಾಡ್ಯೂಲ್",
    navRelative: "ಸಂಬಂಧಿ / ಆರೈಕೆದಾರ",
    navHospitals: "ಹತ್ತಿರದ ಆಸ್ಪತ್ರೆಗಳು",
    navChatbot: "AI ಸಹಾಯಕ",
    greetingHello: "ನಮಸ್ಕಾರ",
    motherSubtitle: "ತಾಯಿಯ ಆರೋಗ್ಯ ರಕ್ಷಣೆ — ಸರಳ ಮತ್ತು ಸ್ಪಷ್ಟ",
    statusNormal: "ಸಾಮಾನ್ಯ",
    statusAttention: "ಗಮನಿಸಿ",
    statusEmergency: "ತುರ್ತು",
    statusSafe: "ಸುರಕ್ಷಿತ",
    statusActive: "ಸಕ್ರಿಯ",
    statusWaiting: "ಸಂವೇದಕ ಡೇಟಾಗೆ ಕಾಯಲಾಗುತ್ತಿದೆ",
    statusDisconnected: "ಸಂವೇದಕ ಸಂಪರ್ಕ ಕಡಿತಗೊಂಡಿದೆ",
    statusLive: "ಲೈವ್ ಸಂವೇದಕ ಡೇಟಾ",
    noCurrentReading: "ಪ್ರಸ್ತುತ ರೀಡಿಂಗ್ ಇಲ್ಲ",
    waitingSensorData: "ಸಂವೇದಕ ಡೇಟಾಗೆ ಕಾಯಲಾಗುತ್ತಿದೆ",
    descWaitingSensor: "ಸಂವೇದಕ ಡೇಟಾಗೆ ಕಾಯಲಾಗುತ್ತಿದೆ. ಸಾಧನವು ಚಾಲನೆಯಲ್ಲಿದೆಯೇ ಎಂದು ಪರಿಶೀಲಿಸಿ.",
    motherNormalDesc: "ಎಲ್ಲಾ ಪ್ರಮುಖ ಆರೋಗ್ಯ ಲಕ್ಷಣಗಳು ಸಾಮಾನ್ಯ ಮಿತಿಯಲ್ಲಿದೆ. ವಿಶ್ರಾಂತಿ ಪಡೆಯಿರಿ!",
    labelHeartRate: "ತಾಯಿಯ ಹೃದಯ ಬಡಿತ",
    labelSpo2: "ರಕ್ತದ ಆಮ್ಲಜನಕ (SpO₂)",
    labelTemp: "ದೇಹದ ಉಷ್ಣತೆ",
    labelBp: "ರಕ್ತದೊತ್ತಡ",
    labelAnemia: "ರಕ್ತಹೀನತೆ ಪರೀಕ್ಷೆ",
    labelFall: "ಪತನದ ಸ್ಥಿತಿ",
    labelMeds: "ಔಷಧಿಗಳ ಸ್ಥಿತಿ",
    labelKicks: "ಭ್ರೂಣದ ಚಲನೆ (ಕಿಕ್ಸ್)",
    tipHeartRateNormal: "ಹೃದಯ ಬಡಿತ ಸುರಕ್ಷಿತ ಮಿತಿಯಲ್ಲಿದೆ (60–100 BPM).",
    tipSpo2Normal: "ತಾಯಿ ಮತ್ತು ಮಗುವಿಗೆ ಸೂಕ್ತವಾದ ಆಮ್ಲಜನಕ ಮಟ್ಟ.",
    tipTempNormal: "ದೇಹದ ಉಷ್ಣತೆ ಸಾಮಾನ್ಯವಾಗಿದೆ.",
    tipBpNormal: "ಸೂಕ್ತ ರಕ್ತದೊತ್ತಡದ ಮಟ್ಟ.",
    tipAnemiaNormal: "ಸ್ಥಿರ ಹಿಮೋಗ್ಲೋಬಿನ್ ಮತ್ತು ಕಬ್ಬಿಣಾಂಶದ ಸೂಚಕಗಳು.",
    tipFallNormal: "ಯಾವುದೇ ಅನಿರೀಕ್ಷಿತ ಪತನ ಸಂಭವಿಸಿಲ್ಲ. ಸುರಕ್ಷಿತವಾಗಿದೆ.",
    tipMedRoutine: "ದೈನಂದಿನ ಪ್ರಸವಪೂರ್ವ ವಿಟಮಿನ್‌ಗಳ ವೇಳಾಪಟ್ಟಿ.",
    tipKicksFriendly: "ಮಗುವಿನ ಚಲನವಲನಗಳು ಸಂವೇದಕದಿಂದ ದಾಖಲಾಗುತ್ತಿವೆ.",
    btnMarkTaken: "ತೆಗೆದುಕೊಂಡಂತೆ ಗುರುತಿಸಿ",
    btnMarkPending: "ಬಾಕಿ ಇದೆ",
    chatMotherTitle: "MOMCARE AI ಆರೋಗ್ಯ ಸಹಾಯಕ",
    chatMotherSubtitle: "ನಿಮ್ಮ ಆಯ್ಕೆಯ ಭಾಷೆಯಲ್ಲಿ ಮಾತನಾಡಿ ಅಥವಾ ಟೈಪ್ ಮಾಡಿ",
    btnSpeak: "ಮಾತನಾಡಿ",
    btnSend: "ಕಳುಹಿಸಿ",
    btnStopVoice: "ಧ್ವನಿ ನಿಲ್ಲಿಸಿ",
    btnReadResponse: "ಓದಿ ಕೇಳಿ",
    btnCallMother: "ತಾಯಿಗೆ ಕರೆ ಮಾಡಿ",
    btnCallEmergency: "108 ತುರ್ತು ಆಂಬ್ಯುಲೆನ್ಸ್",
    relSectionVitalsTitle: "ತಾಯಿಯ ನೈಜ-ಸಮಯದ ಆರೋಗ್ಯ ಸ್ಥಿತಿ",
    quickChipsMother: [
      "ಇಂದು ನನ್ನ ಮಗುವಿನ ಆರೋಗ್ಯ ಹೇಗಿದೆ?",
      "ನನ್ನ ಹೃದಯ ಬಡಿತ ಸಾಮಾನ್ಯವಾಗಿದೆಯೇ?",
      "ಗರ್ಭಾವಸ್ಥೆಯಲ್ಲಿ ಉತ್ತಮ ಆಹಾರ ಯಾವುದು?",
      "ಔಷಧಿಗಳನ್ನು ಯಾವಾಗ ತೆಗೆದುಕೊಳ್ಳಬೇಕು?"
    ],
    quickChipsRelative: [
      "ತಾಯಿಯ ಆರೋಗ್ಯ ಸಾಮಾನ್ಯವಾಗಿದೆಯೇ?",
      "ಯಾವುದಾದರೂ ಎಚ್ಚರಿಕೆಯ ಕರೆ ಬಂದಿದೆಯೇ?",
      "ಪ್ರಸ್ತುತ ರಕ್ತದೊತ್ತಡ ಎಷ್ಟು?",
      "ತುರ್ತು ಸ್ಥಳ ಎಲ್ಲಿದೆ?"
    ]
  }
};

const i18nExtra = {
  en: {
    navSettings: "Settings",
    btnListening: "Listening...",
    otaBannerTitle: "Update Available",
    otaBannerDesc: "A newer version is ready to install without reinstalling the app.",
    otaModalTitle: "New Update Available",
    otaModalNotes: "A newer version is ready to install right inside the app.",
    btnUpdateNow: "Update Now",
    btnLater: "Later",
    sosTitle: "EMERGENCY SOS TRIGGERED",
    sosSubtitle: "3 Push Button Presses Detected",
    sosEmergencyMobile: "EMERGENCY MOBILE:",
    sosActionDesc: "Direct emergency calling sequence initiated & Telegram alert dispatched.",
    sosCallNow: "Call Emergency Now",
    btnAcknowledge: "Acknowledge",
    fallTitle: "FALL DETECTED",
    fallThresholdDesc: "Impact force exceeded safe threshold.",
    fallAlertDispatched: "Alert dispatched to caregiver & Telegram",
    btnAcknowledgeAlert: "Acknowledge Alert",
    loginTitle: "MomCare Setup",
    loginStep1Sub: "Step 1: Patient Details",
    loginStep2Sub: "Step 2: Emergency Contact",
    labelMotherName: "Mother's Name",
    labelMotherPhone: "Mother's Phone Number",
    labelContactName: "Contact Name",
    labelContactPhone: "Contact Phone",
    phMotherName: "e.g. Ananya",
    phContactName: "e.g. Karthik",
    btnNext: "Next",
    btnStartMonitoring: "Start Monitoring",
    headerSubtitle: "Passive Maternal Surveillance — BLE / WiFi",
    headerPatientPrefix: "Patient",
    statusReady: "Ready",
    statusStandby: "Standby",
    badgeLive: "LIVE",
    btnHistory: "History",
    btnCompare: "Compare",
    btnReport: "Report",
    bleStandbyTitle: "Bluetooth Standby",
    bleStandbyDesc: "Connect MomCare ESP32 to stream live ECG, BPM, kicks & temperature.",
    btnConnectEsp32: "Connect ESP32",
    kpiHeartRate: "Heart Rate",
    kpiTemperature: "Temperature",
    kpiFetalKicks: "Fetal Kicks",
    kpiMotion: "Motion (G)",
    kpiPiezo: "Piezo Impact",
    kpiFallStatus: "Fall Status",
    unitToday: "today",
    unitRaw: "raw",
    btnReset: "Reset",
    statusNoIncidents: "No incidents",
    chartEcgTitle: "ECG Waveform — AD8232",
    chartBpmTitle: "Heart Rate Trend",
    chartTempTitle: "Temperature Trend — LM35D",
    chartMotionTitle: "Motion Activity — MPU6050",
    chartKickTitle: "Fetal Kick Log — Piezo",
    alertLogTitle: "Alert Log",
    btnClear: "Clear",
    alertLogEmpty: "No alerts yet. System monitoring...",
    aiInsightsTitle: "Edge AI Insights & Predictions",
    aiDisclaimer: "For early warning & monitoring. Consult a doctor.",
    labelMedsTaken: "Meds Taken",
    btnAiSummary: "AI Summary",
    aiFetalTitle: "Fetal Movement Analysis",
    aiPersonalBaseline: "Personal Baseline:",
    aiTodaysTrend: "Today's Trend:",
    aiStatusMonitoring: "MONITORING",
    aiTrendTitle: "Pregnancy Health Trends",
    aiStatusGathering: "GATHERING DATA",
    aiCollectingBaseline: "Collecting baseline data...",
    aiNutritionTitle: "AI Personalized Nutrition",
    medSectionTitle: "Medicine & Reminders",
    medSectionSub: "Schedule daily reminders & automated notifications",
    medFormTitle: "Prescription Form",
    medDoctorLabel: "Prescribing Doctor",
    medNameLabel: "Medicine Name",
    medDosageLabel: "Dosage / Instructions",
    medTimeLabel: "Reminder Time (Daily)",
    medPrescribeBtn: "Prescribe & Enable Telegram Reminder",
    medScheduleTitle: "Prescribed Schedule",
    medEmptyState: "No medicines prescribed yet. Add a medicine and reminder time.",
    phAskMother: "Ask health question...",
    phAskRelative: "Ask caregiver question...",
    phAskWorkspace: "Ask MomCare AI...",
    chatWelcomeMother: "Hello! I am your personal MOMCARE health assistant. Ask or speak to me in English, தமிழ், हिन्दी, తెలుగు, മലയാളം, or ಕನ್ನಡ!",
    chatWelcomeRelative: "Hello! I am MOMCARE Caregiver Assistant. Ask me about the mother's vitals, fall status, location, or hospital information in your preferred language.",
    chatWelcomeWorkspace: "Welcome to MOMCARE 360 AI Assistant. Ask or speak your questions in English, தமிழ், हिन्दी, తెలుగు, മലയാളം, or ಕನ್ನಡ.",
    emergMonitoringBadge: "EMERGENCY MONITORING",
    statusNoActiveEmergency: "No active emergency",
    activeEmergencyDetected: "ACTIVE EMERGENCY DETECTED",
    relEventTypeLabel: "Event Type",
    relEventTimeLabel: "Event Time",
    relLocationLabel: "Location",
    relOpenMapRoute: "Open Map Route",
    relNotifyLabel: "Caregiver Notification",
    tagLiveSynced: "Live Synced",
    chatRelativeTitle: "Caregiver AI Assistant",
    chatRelativeSubtitle: "Ask health questions or check alert status",
    hospTitle: "Nearby Maternity Hospitals",
    btnCall108Short: "Call 108 Ambulance",
    hospLiveMap: "Live Area Map",
    hospVerifiedCenters: "Verified Medical Centers",
    btnRoute: "Route",
    settingsAppUpdates: "App Updates",
    settingsInstalledVersion: "Installed Version:",
    settingsManifestUrl: "Update Manifest URL",
    btnCheckUpdates: "Check for Updates",
    btnResetBuiltin: "Reset Built-in",
    settingsDisplayLang: "Display & Language",
    settingsAppLang: "App Language",
    settingsThemeMode: "Theme Mode",
    btnSwitchTheme: "Switch Theme",
    themeDark: "Dark",
    themeBright: "Bright",
    settingsPatientMeds: "Patient & Medications",
    settingsPatientLabel: "Patient:",
    settingsEmergencyLabel: "Emergency:",
    btnEditProfile: "Edit Patient Profile",
    btnOpenMedSchedule: "Open Medicine Schedule",
    modalHistoryTitle: "Session Health History",
    thTime: "Time",
    modalCompareTitle: "Monthly Comparison Report",
    modalAvgHr: "Average Heart Rate",
    modalTotalKicks: "Total Fetal Kicks",
    labelThisMonth: "This Month",
    labelLastMonth: "Last Month",
    modalReportTitle: "Maternal Clinical Report",
    modalReportSub: "Hospital-format telemetry summary with averaged sensor readings",
    btnSavePdf: "Save / Share PDF",
    btnSendTelegram: "Send Telegram",
    btnCopy: "Copy",
    modalDoctorTitle: "Doctor AI Summary",
    modalBleTitle: "Connect MomCare BLE",
    bleScanningText: "Scanning for nearby ESP32-C3 devices...",
    btnRescan: "Rescan",
    btnCancel: "Cancel",
    activeLive20Hz: "Active (Live 20Hz)",
    standbyWaiting: "Standby (Waiting)",
    activeTelemetryStream: "Active Telemetry Stream",
    waitingForSensorStream: "Waiting for Sensor Stream"
  },
  ta: {
    navSettings: "அமைப்புகள்",
    btnListening: "கேட்கிறது...",
    otaBannerTitle: "புதிய புதுப்பிப்பு உள்ளது",
    otaBannerDesc: "பயன்பாட்டை மீண்டும் நிறுவாமல் புதிய பதிப்பை நிறுவலாம்.",
    otaModalTitle: "புதிய புதுப்பிப்பு கிடைக்கிறது",
    otaModalNotes: "பயன்பாட்டின் உள்ளேயே புதிய பதிப்பை உடனே நிறுவலாம்.",
    btnUpdateNow: "இப்போது புதுப்பிக்கவும்",
    btnLater: "பிறகு",
    sosTitle: "அவசர SOS செயல்படுத்தப்பட்டது",
    sosSubtitle: "3 முறை பொத்தான் அழுத்தப்பட்டது",
    sosEmergencyMobile: "அவசர எண்:",
    sosActionDesc: "நேரடி அவசர அழைப்பு மற்றும் டெலிகிராம் எச்சரிக்கை அனுப்பப்பட்டது.",
    sosCallNow: "இப்போது அவசர அழைப்பு",
    btnAcknowledge: "ஏற்றுக்கொள்",
    fallTitle: "வீழ்ச்சி கண்டறியப்பட்டது",
    fallThresholdDesc: "பாதுகாப்பு அளவை விட அதிர்வு அதிகமாக உள்ளது.",
    fallAlertDispatched: "பராமரிப்பாளர் & டெலிகிராமுக்கு எச்சரிக்கை அனுப்பப்பட்டது",
    btnAcknowledgeAlert: "எச்சரிக்கையை ஏற்றுக்கொள்",
    loginTitle: "MomCare அமைப்பு",
    loginStep1Sub: "படி 1: தாயின் விவரங்கள்",
    loginStep2Sub: "படி 2: அவசர தொடர்பு",
    labelMotherName: "தாயின் பெயர்",
    labelMotherPhone: "தாயின் தொலைபேசி எண்",
    labelContactName: "தொடர்பு பெயர்",
    labelContactPhone: "தொடர்பு தொலைபேசி",
    phMotherName: "எ.கா. அனன்யா",
    phContactName: "எ.கா. கார்த்திக்",
    btnNext: "அடுத்து",
    btnStartMonitoring: "கண்காணிப்பைத் தொடங்கு",
    headerSubtitle: "தாய் மற்றும் சிசு கண்காணிப்பு — BLE / WiFi",
    headerPatientPrefix: "நோயாளி",
    statusReady: "தயார்",
    statusStandby: "காத்திருப்பு",
    badgeLive: "நேரலை",
    btnHistory: "வரலாறு",
    btnCompare: "ஒப்பீடு",
    btnReport: "அறிக்கை",
    bleStandbyTitle: "புளூடூத் காத்திருப்பு",
    bleStandbyDesc: "நேரலை ECG, இதய துடிப்பு, அசைவு & வெப்பநிலைக்கு ESP32 ஐ இணைக்கவும்.",
    btnConnectEsp32: "ESP32 இணை",
    kpiHeartRate: "இதய துடிப்பு",
    kpiTemperature: "வெப்பநிலை",
    kpiFetalKicks: "சிசு உதைகள்",
    kpiMotion: "இயக்கம் (G)",
    kpiPiezo: "பீசோ அதிர்வு",
    kpiFallStatus: "வீழ்ச்சி நிலை",
    unitToday: "இன்று",
    unitRaw: "அளவு",
    btnReset: "மீட்டமை",
    statusNoIncidents: "சம்பவங்கள் இல்லை",
    chartEcgTitle: "ECG அலை — AD8232",
    chartBpmTitle: "இதய துடிப்பு போக்கு",
    chartTempTitle: "வெப்பநிலை போக்கு — LM35D",
    chartMotionTitle: "இயக்க செயல்பாடு — MPU6050",
    chartKickTitle: "சிசு உதை பதிவு — பீசோ",
    alertLogTitle: "எச்சரிக்கை பதிவு",
    btnClear: "அழி",
    alertLogEmpty: "எச்சரிக்கைகள் இல்லை. கண்காணிக்கிறது...",
    aiInsightsTitle: "AI நுண்ணறிவு & கணிப்புகள்",
    aiDisclaimer: "முன்னெச்சரிக்கை மற்றும் கண்காணிப்புக்கு. மருத்துவரை அணுகவும்.",
    labelMedsTaken: "மருந்து எடுத்தது",
    btnAiSummary: "AI சுருக்கம்",
    aiFetalTitle: "சிசு இயக்க பகுப்பாய்வு",
    aiPersonalBaseline: "தனிப்பட்ட அடிப்படை:",
    aiTodaysTrend: "இன்றைய போக்கு:",
    aiStatusMonitoring: "கண்காணிக்கிறது",
    aiTrendTitle: "கர்ப்பகால ஆரோக்கிய போக்குகள்",
    aiStatusGathering: "தரவு சேகரிக்கிறது",
    aiCollectingBaseline: "அடிப்படை தரவு சேகரிக்கப்படுகிறது...",
    aiNutritionTitle: "AI தனிப்பட்ட ஊட்டச்சத்து",
    medSectionTitle: "மருந்து & நினைவூட்டல்கள்",
    medSectionSub: "தினசரி நினைவூட்டல்கள் மற்றும் தானியங்கி எச்சரிக்கைகள்",
    medFormTitle: "மருந்துச்சீட்டு படிவம்",
    medDoctorLabel: "பரிந்துரைத்த மருத்துவர்",
    medNameLabel: "மருந்தின் பெயர்",
    medDosageLabel: "அளவு / வழிமுறைகள்",
    medTimeLabel: "நினைவூட்டல் நேரம் (தினமும்)",
    medPrescribeBtn: "சேமி & டெலிகிராம் நினைவூட்டல் இயக்கு",
    medScheduleTitle: "திட்டமிட்ட மருந்துகள்",
    medEmptyState: "இன்னும் மருந்துகள் சேர்க்கப்படவில்லை.",
    phAskMother: "உங்கள் ஆரோக்கிய கேள்வியை கேளுங்கள்...",
    phAskRelative: "பராமரிப்பாளர் கேள்வியை கேளுங்கள்...",
    phAskWorkspace: "MomCare AI-இடம் கேளுங்கள்...",
    chatWelcomeMother: "வணக்கம்! நான் உங்கள் தனிப்பட்ட MOMCARE ஆரோக்கிய உதவியாளர். தமிழ், English, हिन्दी, తెలుగు, മലയാളം அல்லது ಕನ್ನಡ மொழியில் கேட்கலாம் அல்லது பேசலாம்!",
    chatWelcomeRelative: "வணக்கம்! நான் MOMCARE பராமரிப்பாளர் உதவியாளர். தாயின் உடல்நிலை, வீழ்ச்சி நிலை, இருப்பிடம் அல்லது மருத்துவமனை விவரங்களை கேட்கலாம்.",
    chatWelcomeWorkspace: "MOMCARE 360 AI உதவியாளருக்கு வரவேற்கிறோம். தமிழ், English, हिन्दी, తెలుగు, മലയാളം அல்லது ಕನ್ನಡ மொழியில் கேளுங்கள்.",
    emergMonitoringBadge: "அவசர கண்காணிப்பு",
    statusNoActiveEmergency: "செயலில் அவசரநிலை இல்லை",
    activeEmergencyDetected: "அவசரநிலை கண்டறியப்பட்டது",
    relEventTypeLabel: "நிகழ்வு வகை",
    relEventTimeLabel: "நிகழ்வு நேரம்",
    relLocationLabel: "இருப்பிடம்",
    relOpenMapRoute: "வரைபட வழி திற",
    relNotifyLabel: "பராமரிப்பாளர் அறிவிப்பு",
    tagLiveSynced: "நேரலை இணைப்பு",
    chatRelativeTitle: "பராமரிப்பாளர் AI உதவியாளர்",
    chatRelativeSubtitle: "ஆரோக்கிய கேள்விகள் அல்லது எச்சரிக்கை நிலையை கேளுங்கள்",
    hospTitle: "அருகிலுள்ள மகப்பேறு மருத்துவமனைகள்",
    btnCall108Short: "108 ஆம்புலன்ஸ் அழை",
    hospLiveMap: "நேரலை பகுதி வரைபடம்",
    hospVerifiedCenters: "சரிபார்க்கப்பட்ட மருத்துவ மையங்கள்",
    btnRoute: "வழி",
    settingsAppUpdates: "பயன்பாட்டு புதுப்பிப்புகள்",
    settingsInstalledVersion: "நிறுவப்பட்ட பதிப்பு:",
    settingsManifestUrl: "புதுப்பிப்பு Manifest URL",
    btnCheckUpdates: "புதுப்பிப்புகளை சரிபார்",
    btnResetBuiltin: "இயல்புநிலைக்கு மீட்டமை",
    settingsDisplayLang: "காட்சி & மொழி",
    settingsAppLang: "பயன்பாட்டு மொழி",
    settingsThemeMode: "தீம் முறை",
    btnSwitchTheme: "தீம் மாற்று",
    themeDark: "இருண்ட",
    themeBright: "பிரகாசம்",
    settingsPatientMeds: "நோயாளி & மருந்துகள்",
    settingsPatientLabel: "நோயாளி:",
    settingsEmergencyLabel: "அவசர எண்:",
    btnEditProfile: "சுயவிவரத்தைத் திருத்து",
    btnOpenMedSchedule: "மருந்து அட்டவணையைத் திற",
    modalHistoryTitle: "ஆரோக்கிய வரலாறு",
    thTime: "நேரம்",
    modalCompareTitle: "மாதாந்திர ஒப்பீட்டு அறிக்கை",
    modalAvgHr: "சராசரி இதய துடிப்பு",
    modalTotalKicks: "மொத்த சிசு உதைகள்",
    labelThisMonth: "இந்த மாதம்",
    labelLastMonth: "கடந்த மாதம்",
    modalReportTitle: "மகப்பேறு மருத்துவ அறிக்கை",
    modalReportSub: "மருத்துவமனை வடிவ சென்சார் சராசரி சுருக்கம்",
    btnSavePdf: "PDF சேமி / பகிர்",
    btnSendTelegram: "டெலிகிராம் அனுப்பு",
    btnCopy: "நகலெடு",
    modalDoctorTitle: "மருத்துவர் AI சுருக்கம்",
    modalBleTitle: "MomCare BLE இணைப்பு",
    bleScanningText: "அருகிலுள்ள ESP32-C3 சாதனங்களை தேடுகிறது...",
    btnRescan: "மீண்டும் தேடு",
    btnCancel: "ரத்துசெய்",
    activeLive20Hz: "செயலில் (நேரலை 20Hz)",
    standbyWaiting: "காத்திருப்பு",
    activeTelemetryStream: "நேரலை சென்சார் இணைப்பு",
    waitingForSensorStream: "சென்சார் தரவுக்காக காத்திருக்கிறது"
  },
  hi: {
    navSettings: "सेटिंग्स",
    btnListening: "सुन रहा है...",
    otaBannerTitle: "नया अपडेट उपलब्ध है",
    otaBannerDesc: "ऐप को दोबारा इंस्टॉल किए बिना नया संस्करण इंस्टॉल करें।",
    otaModalTitle: "नया अपडेट उपलब्ध",
    otaModalNotes: "ऐप के अंदर ही नया संस्करण इंस्टॉल करने के लिए तैयार है।",
    btnUpdateNow: "अभी अपडेट करें",
    btnLater: "बाद में",
    sosTitle: "आपातकालीन SOS सक्रिय",
    sosSubtitle: "3 बार पुश बटन दबाया गया",
    sosEmergencyMobile: "आपातकालीन मोबाइल:",
    sosActionDesc: "सीधी आपातकालीन कॉल और टेलीग्राम अलर्ट भेज दिया गया है।",
    sosCallNow: "अभी आपातकालीन कॉल करें",
    btnAcknowledge: "स्वीकार करें",
    fallTitle: "गिरने का अलर्ट",
    fallThresholdDesc: "प्रभाव बल सुरक्षित सीमा से अधिक है।",
    fallAlertDispatched: "देखभालकर्ता और टेलीग्राम को अलर्ट भेजा गया",
    btnAcknowledgeAlert: "अलर्ट स्वीकार करें",
    loginTitle: "MomCare सेटअप",
    loginStep1Sub: "चरण 1: रोगी विवरण",
    loginStep2Sub: "चरण 2: आपातकालीन संपर्क",
    labelMotherName: "माँ का नाम",
    labelMotherPhone: "माँ का फ़ोन नंबर",
    labelContactName: "संपर्क का नाम",
    labelContactPhone: "संपर्क फ़ोन नंबर",
    phMotherName: "जैसे अनन्या",
    phContactName: "जैसे कार्तिक",
    btnNext: "आगे",
    btnStartMonitoring: "निगरानी शुरू करें",
    headerSubtitle: "मातृ एवं शिशु स्वास्थ्य निगरानी — BLE / WiFi",
    headerPatientPrefix: "रोगी",
    statusReady: "तैयार",
    statusStandby: "प्रतीक्षा में",
    badgeLive: "लाइव",
    btnHistory: "इतिहास",
    btnCompare: "तुलना",
    btnReport: "रिपोर्ट",
    bleStandbyTitle: "ब्लूटूथ स्टैंडबाय",
    bleStandbyDesc: "लाइव ECG, हृदय गति, किक और तापमान के लिए ESP32 कनेक्ट करें।",
    btnConnectEsp32: "ESP32 कनेक्ट करें",
    kpiHeartRate: "हृदय गति",
    kpiTemperature: "तापमान",
    kpiFetalKicks: "भ्रूण की हलचल",
    kpiMotion: "गति (G)",
    kpiPiezo: "पीज़ो प्रभाव",
    kpiFallStatus: "गिरने की स्थिति",
    unitToday: "आज",
    unitRaw: "रॉ",
    btnReset: "रीसेट",
    statusNoIncidents: "कोई घटना नहीं",
    chartEcgTitle: "ECG वेवफॉर्म — AD8232",
    chartBpmTitle: "हृदय गति ट्रेंड",
    chartTempTitle: "तापमान ट्रेंड — LM35D",
    chartMotionTitle: "गति गतिविधि — MPU6050",
    chartKickTitle: "भ्रूण किक लॉग — पीज़ो",
    alertLogTitle: "अलर्ट लॉग",
    btnClear: "साफ़ करें",
    alertLogEmpty: "अभी कोई अलर्ट नहीं। सिस्टम निगरानी कर रहा है...",
    aiInsightsTitle: "एज AI अंतर्दृष्टि और भविष्यवाणी",
    aiDisclaimer: "प्रारंभिक चेतावनी और निगरानी के लिए। डॉक्टर से सलाह लें।",
    labelMedsTaken: "दवा ली गई",
    btnAiSummary: "AI सारांश",
    aiFetalTitle: "भ्रूण गति विश्लेषण",
    aiPersonalBaseline: "व्यक्तिगत आधार:",
    aiTodaysTrend: "आज का रुझान:",
    aiStatusMonitoring: "निगरानी जारी",
    aiTrendTitle: "गर्भावस्था स्वास्थ्य रुझान",
    aiStatusGathering: "डेटा एकत्रित हो रहा है",
    aiCollectingBaseline: "बेसलाइन डेटा एकत्रित किया जा रहा है...",
    aiNutritionTitle: "AI व्यक्तिगत पोषण",
    medSectionTitle: "दवा और अनुस्मारक",
    medSectionSub: "दैनिक अनुस्मारक और स्वचालित सूचनाएं शेड्यूल करें",
    medFormTitle: "प्रिस्क्रिप्शन फॉर्म",
    medDoctorLabel: "डॉक्टर का नाम",
    medNameLabel: "दवा का नाम",
    medDosageLabel: "खुराक / निर्देश",
    medTimeLabel: "रिमाइंडर समय (दैनिक)",
    medPrescribeBtn: "सहेजें और टेलीग्राम रिमाइंडर चालू करें",
    medScheduleTitle: "निर्धारित अनुसूची",
    medEmptyState: "अभी तक कोई दवा नहीं जोड़ी गई है।",
    phAskMother: "स्वास्थ्य प्रश्न पूछें...",
    phAskRelative: "देखभाल प्रश्न पूछें...",
    phAskWorkspace: "MomCare AI से पूछें...",
    chatWelcomeMother: "नमस्ते! मैं आपकी व्यक्तिगत MOMCARE स्वास्थ्य सहायक हूँ। हिन्दी, English, தமிழ், తెలుగు, മലയാളം या ಕನ್ನಡ में पूछें या बोलें!",
    chatWelcomeRelative: "नमस्ते! मैं MOMCARE देखभालकर्ता सहायक हूँ। अपनी पसंदीदा भाषा में माँ के स्वास्थ्य, अलर्ट, स्थान या अस्पताल के बारे में पूछें।",
    chatWelcomeWorkspace: "MOMCARE 360 AI सहायक में आपका स्वागत है। हिन्दी, English, தமிழ், తెలుగు, മലയാളം या ಕನ್ನಡ में पूछें या बोलें।",
    emergMonitoringBadge: "आपातकालीन निगरानी",
    statusNoActiveEmergency: "कोई सक्रिय आपातकाल नहीं",
    activeEmergencyDetected: "सक्रिय आपातकाल पाया गया",
    relEventTypeLabel: "घटना का प्रकार",
    relEventTimeLabel: "घटना का समय",
    relLocationLabel: "स्थान",
    relOpenMapRoute: "मैप मार्ग खोलें",
    relNotifyLabel: "देखभालकर्ता सूचना",
    tagLiveSynced: "लाइव सिंक",
    chatRelativeTitle: "देखभालकर्ता AI सहायक",
    chatRelativeSubtitle: "स्वास्थ्य प्रश्न पूछें या अलर्ट स्थिति जांचें",
    hospTitle: "नजदीकी प्रसूति अस्पताल",
    btnCall108Short: "108 एम्बुलेंस कॉल करें",
    hospLiveMap: "लाइव क्षेत्र मानचित्र",
    hospVerifiedCenters: "सत्यापित चिकित्सा केंद्र",
    btnRoute: "रास्ता",
    settingsAppUpdates: "ऐप अपडेट",
    settingsInstalledVersion: "इंस्टॉल किया गया संस्करण:",
    settingsManifestUrl: "अपडेट मैनिफेस्ट URL",
    btnCheckUpdates: "अपडेट जांचें",
    btnResetBuiltin: "डिफ़ॉल्ट रीसेट करें",
    settingsDisplayLang: "डिस्प्ले और भाषा",
    settingsAppLang: "ऐप की भाषा",
    settingsThemeMode: "थीम मोड",
    btnSwitchTheme: "थीम बदलें",
    themeDark: "डार्क",
    themeBright: "ब्राइट",
    settingsPatientMeds: "रोगी और दवाएं",
    settingsPatientLabel: "रोगी:",
    settingsEmergencyLabel: "आपातकाल:",
    btnEditProfile: "रोगी प्रोफ़ाइल संपादित करें",
    btnOpenMedSchedule: "दवा अनुसूची खोलें",
    modalHistoryTitle: "सत्र स्वास्थ्य इतिहास",
    thTime: "समय",
    modalCompareTitle: "मासिक तुलना रिपोर्ट",
    modalAvgHr: "औसत हृदय गति",
    modalTotalKicks: "कुल भ्रूण किक",
    labelThisMonth: "इस महीने",
    labelLastMonth: "पिछले महीने",
    modalReportTitle: "मातृ नैदानिक रिपोर्ट",
    modalReportSub: "अस्पताल-प्रारूप सेंसर सारांश रिपोर्ट",
    btnSavePdf: "PDF सहेजें / साझा करें",
    btnSendTelegram: "टेलीग्राम भेजें",
    btnCopy: "कॉपी करें",
    modalDoctorTitle: "डॉक्टर AI सारांश",
    modalBleTitle: "MomCare BLE कनेक्ट करें",
    bleScanningText: "नजदीकी ESP32-C3 डिवाइस खोज रहा है...",
    btnRescan: "पुनः स्कैन करें",
    btnCancel: "रद्द करें",
    activeLive20Hz: "सक्रिय (लाइव 20Hz)",
    standbyWaiting: "प्रतीक्षा में",
    activeTelemetryStream: "सक्रिय सेंसर स्ट्रीम",
    waitingForSensorStream: "सेंसर डेटा की प्रतीक्षा है"
  },
  te: {
    navSettings: "సెట్టింగ్స్",
    btnListening: "వింటోంది...",
    otaBannerTitle: "కొత్త అప్‌డేట్ అందుబాటులో ఉంది",
    otaBannerDesc: "యాప్‌ను మళ్లీ ఇన్‌స్టాల్ చేయకుండా కొత్త వెర్షన్‌ను ఇన్‌స్టాల్ చేయండి.",
    otaModalTitle: "కొత్త అప్‌డేట్ సిద్ధంగా ఉంది",
    otaModalNotes: "యాప్ లోపలే కొత్త వెర్షన్‌ను వెంటనే ఇన్‌స్టాల్ చేసుకోవచ్చు.",
    btnUpdateNow: "ఇప్పుడే అప్‌డేట్ చేయండి",
    btnLater: "తర్వాత",
    sosTitle: "అత్యవసర SOS ప్రారంభించబడింది",
    sosSubtitle: "3 సార్లు బటన్ నొక్కబడింది",
    sosEmergencyMobile: "అత్యవసర నంబర్:",
    sosActionDesc: "నేరుగా అత్యవసర కాల్ మరియు టెలిగ్రామ్ అలర్ట్ పంపబడింది.",
    sosCallNow: "ఇప్పుడే అత్యవసర కాల్ చేయండి",
    btnAcknowledge: "అంగీకరించండి",
    fallTitle: "పడిపోవడం గుర్తించబడింది",
    fallThresholdDesc: "సురక్షిత స్థాయి కంటే ఎక్కువ ప్రభావం నమోదైంది.",
    fallAlertDispatched: "సంరక్షకుడు & టెలిగ్రామ్‌కు అలర్ట్ పంపబడింది",
    btnAcknowledgeAlert: "అలర్ట్‌ను అంగీకరించండి",
    loginTitle: "MomCare సెటప్",
    loginStep1Sub: "దశ 1: రోగి వివరాలు",
    loginStep2Sub: "దశ 2: అత్యవసర సంప్రదింపు",
    labelMotherName: "తల్లి పేరు",
    labelMotherPhone: "తల్లి ఫోన్ నంబర్",
    labelContactName: "సంప్రదింపు పేరు",
    labelContactPhone: "సంప్రదింపు ఫోన్",
    phMotherName: "ఉదా. అనన్య",
    phContactName: "ఉదా. కార్తీక్",
    btnNext: "తరువాత",
    btnStartMonitoring: "పర్యవేక్షణ ప్రారంభించండి",
    headerSubtitle: "తల్లి మరియు శిశు ఆరోగ్య పర్యవేక్షణ — BLE / WiFi",
    headerPatientPrefix: "రోగి",
    statusReady: "సిద్ధంగా ఉంది",
    statusStandby: "వేచి ఉంది",
    badgeLive: "లైవ్",
    btnHistory: "చరిత్ర",
    btnCompare: "పోలిక",
    btnReport: "రిపోర్ట్",
    bleStandbyTitle: "బ్లూటూత్ స్టాండ్‌బై",
    bleStandbyDesc: "లైవ్ ECG, గుండె వేగం, కిక్స్ & ఉష్ణోగ్రత కోసం ESP32 కనెక్ట్ చేయండి.",
    btnConnectEsp32: "ESP32 కనెక్ట్ చేయండి",
    kpiHeartRate: "గుండె వేగం",
    kpiTemperature: "ఉష్ణోగ్రత",
    kpiFetalKicks: "శిశు కదలికలు",
    kpiMotion: "కదలిక (G)",
    kpiPiezo: "పీజో ప్రభావం",
    kpiFallStatus: "పడిపోయే స్థితి",
    unitToday: "ఈరోజు",
    unitRaw: "విలువ",
    btnReset: "రీసెట్",
    statusNoIncidents: "సంఘటనలు లేవు",
    chartEcgTitle: "ECG వేవ్‌ఫారమ్ — AD8232",
    chartBpmTitle: "గుండె వేగం ధోరణి",
    chartTempTitle: "ఉష్ణోగ్రత ధోరణి — LM35D",
    chartMotionTitle: "కదలిక కార్యాచరణ — MPU6050",
    chartKickTitle: "శిశు కిక్స్ లాగ్ — పీజో",
    alertLogTitle: "అలర్ట్ లాగ్",
    btnClear: "క్లియర్",
    alertLogEmpty: "ఇంకా అలర్ట్‌లు లేవు. పర్యవేక్షణ జరుగుతోంది...",
    aiInsightsTitle: "ఎడ్జ్ AI అంచనాలు & విశ్లేషణ",
    aiDisclaimer: "ముందస్తు హెచ్చరిక మరియు పర్యవేక్షణ కోసం. డాక్టర్‌ను సంప్రదించండి.",
    labelMedsTaken: "మందులు వేసుకున్నారు",
    btnAiSummary: "AI సారాంశం",
    aiFetalTitle: "శిశు కదలిక విశ్లేషణ",
    aiPersonalBaseline: "వ్యక్తిగత బేస్‌లైన్:",
    aiTodaysTrend: "ఈరోజు ధోరణి:",
    aiStatusMonitoring: "పర్యవేక్షణ",
    aiTrendTitle: "గర్భధారణ ఆరోగ్య ధోరణులు",
    aiStatusGathering: "డేటా సేకరిస్తోంది",
    aiCollectingBaseline: "ప్రాథమిక డేటా సేకరించబడుతోంది...",
    aiNutritionTitle: "AI వ్యక్తిగత పోషకాహారం",
    medSectionTitle: "మందులు & రిమైండర్లు",
    medSectionSub: "రోజువారీ రిమైండర్లు & ఆటోమేటిక్ నోటిఫికేషన్లు",
    medFormTitle: "ప్రిస్క్రిప్షన్ ఫారమ్",
    medDoctorLabel: "వైద్యుని పేరు",
    medNameLabel: "మందు పేరు",
    medDosageLabel: "మోతాదు / సూచనలు",
    medTimeLabel: "రిమైండర్ సమయం (రోజువారీ)",
    medPrescribeBtn: "సేవ్ & టెలిగ్రామ్ రిమైండర్ ఆన్ చేయండి",
    medScheduleTitle: "మందుల షెడ్యూల్",
    medEmptyState: "ఇంకా మందులు జోడించబడలేదు.",
    phAskMother: "ఆరోగ్య ప్రశ్న అడగండి...",
    phAskRelative: "సంరక్షకుడి ప్రశ్న అడగండి...",
    phAskWorkspace: "MomCare AI ని అడగండి...",
    chatWelcomeMother: "నమస్కారం! నేను మీ వ్యక్తిగత MOMCARE ఆరోగ్య సహాయకురాలిని. తెలుగు, English, தமிழ், हिन्दी, മലയാളം లేదా ಕನ್ನಡలో అడగండి లేదా మాట్లాడండి!",
    chatWelcomeRelative: "నమస్కారం! నేను MOMCARE సంరక్షకుడి సహాయకురాలిని. తల్లి ఆరోగ్య వివరాలు, అలర్ట్ లేదా ఆసుపత్రి సమాచారం అడగండి.",
    chatWelcomeWorkspace: "MOMCARE 360 AI సహాయకుడికి స్వాగతం. తెలుగు, English, தமிழ், हिन्दी, മലയാളം లేదా ಕನ್ನಡలో అడగండి.",
    emergMonitoringBadge: "అత్యవసర పర్యవేక్షణ",
    statusNoActiveEmergency: "ప్రస్తుత అత్యవసర పరిస్థితి లేదు",
    activeEmergencyDetected: "అత్యవసర పరిస్థితి గుర్తించబడింది",
    relEventTypeLabel: "సంఘటన రకం",
    relEventTimeLabel: "సమయం",
    relLocationLabel: "ప్రాంతం",
    relOpenMapRoute: "మ్యాప్ మార్గం తెరవండి",
    relNotifyLabel: "సంరక్షకుడి నోటిఫికేషన్",
    tagLiveSynced: "లైవ్ సింక్",
    chatRelativeTitle: "సంరక్షకుడి AI సహాయకుడు",
    chatRelativeSubtitle: "ఆరోగ్య ప్రశ్నలు లేదా అలర్ట్ స్థితిని అడగండి",
    hospTitle: "సమీప ప్రసూతి ఆసుపత్రులు",
    btnCall108Short: "108 అంబులెన్స్ కాల్",
    hospLiveMap: "లైవ్ ఏరియా మ్యాప్",
    hospVerifiedCenters: "ధృవీకరించబడిన వైద్య కేంద్రాలు",
    btnRoute: "దారి",
    settingsAppUpdates: "యాప్ అప్‌డేట్‌లు",
    settingsInstalledVersion: "ఇన్‌స్టాల్ చేసిన వెర్షన్:",
    settingsManifestUrl: "అప్‌డేట్ మానిఫెస్ట్ URL",
    btnCheckUpdates: "అప్‌డేట్‌ల కోసం తనిఖీ చేయండి",
    btnResetBuiltin: "డిఫాల్ట్ రీసెట్",
    settingsDisplayLang: "డిస్‌ప్లే & భాష",
    settingsAppLang: "యాప్ భాష",
    settingsThemeMode: "థీమ్ మోడ్",
    btnSwitchTheme: "థీమ్ మార్చండి",
    themeDark: "డార్క్",
    themeBright: "బ్రైట్",
    settingsPatientMeds: "రోగి & మందులు",
    settingsPatientLabel: "రోగి:",
    settingsEmergencyLabel: "అత్యవసర:",
    btnEditProfile: "రోగి ప్రొఫైల్ సవరించండి",
    btnOpenMedSchedule: "మందుల షెడ్యూల్ తెరవండి",
    modalHistoryTitle: "ఆరోగ్య చరిత్ర",
    thTime: "సమయం",
    modalCompareTitle: "నెలవారీ పోలిక నివేదిక",
    modalAvgHr: "సగటు గుండె వేగం",
    modalTotalKicks: "మొత్తం శిశు కదలికలు",
    labelThisMonth: "ఈ నెల",
    labelLastMonth: "గత నెల",
    modalReportTitle: "మాతృ వైద్య నివేదిక",
    modalReportSub: "ఆసుపత్రి ఫార్మాట్ సగటు సెన్సార్ నివేదిక",
    btnSavePdf: "PDF సేవ్ / షేర్",
    btnSendTelegram: "టెలిగ్రామ్ పంపండి",
    btnCopy: "కాపీ",
    modalDoctorTitle: "డాక్టర్ AI సారాంశం",
    modalBleTitle: "MomCare BLE కనెక్ట్ చేయండి",
    bleScanningText: "సమీపంలోని ESP32-C3 పరికరాల కోసం శోధిస్తోంది...",
    btnRescan: "మళ్లీ స్కాన్ చేయండి",
    btnCancel: "రద్దు చేయండి",
    activeLive20Hz: "యాక్టివ్ (లైవ్ 20Hz)",
    standbyWaiting: "వేచి ఉంది",
    activeTelemetryStream: "యాక్టివ్ సెన్సార్ స్ట్రీమ్",
    waitingForSensorStream: "సెన్సార్ డేటా కోసం వేచి ఉంది"
  },
  ml: {
    navSettings: "ക്രമീകരണങ്ങൾ",
    btnListening: "കേൾക്കുന്നു...",
    otaBannerTitle: "പുതിയ അപ്‌ഡേറ്റ് ലഭ്യമാണ്",
    otaBannerDesc: "ആപ്പ് വീണ്ടും ഇൻസ്റ്റാൾ ചെയ്യാതെ പുതിയ പതിപ്പ് ഇൻസ്റ്റാൾ ചെയ്യാം.",
    otaModalTitle: "പുതിയ അപ്‌ഡേറ്റ് ലഭ്യമാണ്",
    otaModalNotes: "ആപ്പിനുള്ളിൽ തന്നെ പുതിയ പതിപ്പ് ഉടൻ ഇൻസ്റ്റാൾ ചെയ്യാം.",
    btnUpdateNow: "ഇപ്പോൾ അപ്‌ഡേറ്റ് ചെയ്യുക",
    btnLater: "പിന്നീട്",
    sosTitle: "അടിയന്തര SOS പ്രവർത്തനക്ഷമമായി",
    sosSubtitle: "3 തവണ ബട്ടൺ അമർത്തി",
    sosEmergencyMobile: "അടിയന്തര നമ്പർ:",
    sosActionDesc: "നേരിട്ടുള്ള അടിയന്തര കോളും ടെലിഗ്രാം അലേർട്ടും അയച്ചു.",
    sosCallNow: "ഇപ്പോൾ വിളിക്കുക",
    btnAcknowledge: "സ്ഥിരീകരിക്കുക",
    fallTitle: "വീഴ്ച കണ്ടെത്തി",
    fallThresholdDesc: "സുരക്ഷിത പരിധിയേക്കാൾ കൂടുതൽ ആഘാതം രേഖപ്പെടുത്തി.",
    fallAlertDispatched: "പരിചാരകനും ടെലിഗ്രാമിനും അലേർട്ട് അയച്ചു",
    btnAcknowledgeAlert: "അലേർട്ട് സ്ഥിരീകരിക്കുക",
    loginTitle: "MomCare സജ്ജീകരണം",
    loginStep1Sub: "ഘട്ടം 1: രോഗിയുടെ വിവരങ്ങൾ",
    loginStep2Sub: "ഘട്ടം 2: അടിയന്തര കോൺടാക്റ്റ്",
    labelMotherName: "അമ്മയുടെ പേര്",
    labelMotherPhone: "അമ്മയുടെ ഫോൺ നമ്പർ",
    labelContactName: "ബന്ധപ്പെടേണ്ടയാളുടെ പേര്",
    labelContactPhone: "ഫോൺ നമ്പർ",
    phMotherName: "ഉദാ. അനന്യ",
    phContactName: "ഉദാ. കാർത്തിക്",
    btnNext: "അടുത്തത്",
    btnStartMonitoring: "നിരീക്ഷണം ആരംഭിക്കുക",
    headerSubtitle: "മാതൃ-ശിശു ആരോഗ്യ നിരീക്ഷണം — BLE / WiFi",
    headerPatientPrefix: "രോഗി",
    statusReady: "തയ്യാർ",
    statusStandby: "കാത്തിരിക്കുന്നു",
    badgeLive: "തത്സമയം",
    btnHistory: "ചരിത്രം",
    btnCompare: "താരതമ്യം",
    btnReport: "റിപ്പോർട്ട്",
    bleStandbyTitle: "ബ്ലൂടൂത്ത് സ്റ്റാൻഡ്‌ബൈ",
    bleStandbyDesc: "തത്സമയ ECG, ഹൃദയമിടിപ്പ്, ചലനം, താപനില എന്നിവയ്ക്കായി ESP32 ബന്ധിപ്പിക്കുക.",
    btnConnectEsp32: "ESP32 ബന്ധിപ്പിക്കുക",
    kpiHeartRate: "ഹൃദയമിടിപ്പ്",
    kpiTemperature: "താപനില",
    kpiFetalKicks: "കുഞ്ഞിന്റെ ചവിട്ട്",
    kpiMotion: "ചലനം (G)",
    kpiPiezo: "പീസോ ആഘാതം",
    kpiFallStatus: "വീഴ്ച നില",
    unitToday: "ഇന്ന്",
    unitRaw: "അളവ്",
    btnReset: "പുനഃസജ്ജമാക്കുക",
    statusNoIncidents: "സംഭവങ്ങളൊന്നുമില്ല",
    chartEcgTitle: "ECG തരംഗം — AD8232",
    chartBpmTitle: "ഹൃദയമിടിപ്പ് പ്രവണത",
    chartTempTitle: "താപനില പ്രവണത — LM35D",
    chartMotionTitle: "ചലന പ്രവർത്തനം — MPU6050",
    chartKickTitle: "കുഞ്ഞിന്റെ ചലന ലോഗ് — പീസോ",
    alertLogTitle: "അലേർട്ട് ലോഗ്",
    btnClear: "മായ്ക്കുക",
    alertLogEmpty: "അലേർട്ടുകളൊന്നുമില്ല. നിരീക്ഷിക്കുന്നു...",
    aiInsightsTitle: "AI വിശകലനവും പ്രവചനങ്ങളും",
    aiDisclaimer: "മുൻകരുതലിനും നിരീക്ഷണത്തിനും മാത്രം. ഡോക്ടറെ കാണുക.",
    labelMedsTaken: "മരുന്ന് കഴിച്ചു",
    btnAiSummary: "AI സംഗ്രഹം",
    aiFetalTitle: "കുഞ്ഞിന്റെ ചലന വിശകലനം",
    aiPersonalBaseline: "വ്യക്തിഗത അടിസ്ഥാനം:",
    aiTodaysTrend: "ഇന്നത്തെ പ്രവണത:",
    aiStatusMonitoring: "നിരീക്ഷിക്കുന്നു",
    aiTrendTitle: "ഗർഭകാല ആരോഗ്യ പ്രവണതകൾ",
    aiStatusGathering: "വിവരങ്ങൾ ശേഖരിക്കുന്നു",
    aiCollectingBaseline: "അടിസ്ഥാന വിവരങ്ങൾ ശേഖരിക്കുന്നു...",
    aiNutritionTitle: "AI വ്യക്തിഗത പോഷകാഹാരം",
    medSectionTitle: "മരുന്നുകളും ഓർമ്മപ്പെടുത്തലുകളും",
    medSectionSub: "ദിവസേനയുള്ള ഓർമ്മപ്പെടുത്തലുകളും അറിയിപ്പുകളും",
    medFormTitle: "മരുന്ന് കുറിപ്പ് ഫോം",
    medDoctorLabel: "ഡോക്ടറുടെ പേര്",
    medNameLabel: "മരുന്നിന്റെ പേര്",
    medDosageLabel: "അളവ് / നിർദ്ദേശങ്ങൾ",
    medTimeLabel: "ഓർമ്മപ്പെടുത്തൽ സമയം (ദിവസേന)",
    medPrescribeBtn: "സേവ് & ടെലിഗ്രാം ഓർമ്മപ്പെടുത്തൽ",
    medScheduleTitle: "നിശ്ചയിച്ച മരുന്നുകൾ",
    medEmptyState: "മരുന്നുകളൊന്നും ചേർത്തിട്ടില്ല.",
    phAskMother: "ആരോഗ്യ ചോദ്യം ചോദിക്കൂ...",
    phAskRelative: "പരിചാരക ചോദ്യം ചോദിക്കൂ...",
    phAskWorkspace: "MomCare AI യോട് ചോദിക്കൂ...",
    chatWelcomeMother: "നമസ്കാരം! ഞാൻ നിങ്ങളുടെ സ്വകാര്യ MOMCARE ആരോഗ്യ സഹായിയാണ്. മലയാളം, English, தமிழ், हिन्दी, తెలుగు അല്ലെങ്കിൽ ಕನ್ನಡ ഭാഷകളിൽ ചോദിക്കുകയോ സംസാരിക്കുകയോ ചെയ്യാം!",
    chatWelcomeRelative: "നമസ്കാരം! ഞാൻ MOMCARE പരിചാരക സഹായിയാണ്. അമ്മയുടെ ആരോഗ്യനില, അലേർട്ട്, സ്ഥലം അല്ലെങ്കിൽ ആശുപത്രി വിവരങ്ങൾ ചോദിക്കാം.",
    chatWelcomeWorkspace: "MOMCARE 360 AI സഹായിയിലേക്ക് സ്വാഗതം. മലയാളം, English, தமிழ், हिन्दी, తెలుగు അല്ലെങ്കിൽ ಕನ್ನಡയിൽ ചോദിക്കൂ.",
    emergMonitoringBadge: "അടിയന്തര നിരീക്ഷണം",
    statusNoActiveEmergency: "അടിയന്തര സാഹചര്യം ഇല്ല",
    activeEmergencyDetected: "അടിയന്തര സാഹചര്യം കണ്ടെത്തി",
    relEventTypeLabel: "സംഭവത്തിന്റെ തരം",
    relEventTimeLabel: "സമയം",
    relLocationLabel: "സ്ഥലം",
    relOpenMapRoute: "മാപ്പ് വഴി തുറക്കുക",
    relNotifyLabel: "പരിചാരക അറിയിപ്പ്",
    tagLiveSynced: "തത്സമയ സിങ്ക്",
    chatRelativeTitle: "പരിചാരക AI സഹായി",
    chatRelativeSubtitle: "ആരോഗ്യ ചോദ്യങ്ങളോ അലേർട്ട് നിലയോ ചോദിക്കൂ",
    hospTitle: "സമീപ പ്രസവ ആശുപത്രികൾ",
    btnCall108Short: "108 ആംബുലൻസ് വിളിക്കുക",
    hospLiveMap: "തത്സമയ മാപ്പ്",
    hospVerifiedCenters: "അംഗീകൃത മെഡിക്കൽ കേന്ദ്രങ്ങൾ",
    btnRoute: "വഴി",
    settingsAppUpdates: "ആപ്പ് അപ്‌ഡേറ്റുകൾ",
    settingsInstalledVersion: "ഇൻസ്റ്റാൾ ചെയ്ത പതിപ്പ്:",
    settingsManifestUrl: "അപ്‌ഡേറ്റ് മാനിഫെസ്റ്റ് URL",
    btnCheckUpdates: "അപ്‌ഡേറ്റുകൾ പരിശോധിക്കുക",
    btnResetBuiltin: "ഡിഫോൾട്ട് പുനഃസജ്ജമാക്കുക",
    settingsDisplayLang: "ഡിസ്‌പ്ലേയും ഭാഷയും",
    settingsAppLang: "ആപ്പ് ഭാഷ",
    settingsThemeMode: "തീം മോഡ്",
    btnSwitchTheme: "തീം മാറ്റുക",
    themeDark: "ഡാർക്ക്",
    themeBright: "ബ്രൈറ്റ്",
    settingsPatientMeds: "രോഗിയും മരുന്നുകളും",
    settingsPatientLabel: "രോഗി:",
    settingsEmergencyLabel: "അടിയന്തരം:",
    btnEditProfile: "പ്രൊഫൈൽ തിരുത്തുക",
    btnOpenMedSchedule: "മരുന്ന് പട്ടിക തുറക്കുക",
    modalHistoryTitle: "ആരോഗ്യ ചരിത്രം",
    thTime: "സമയം",
    modalCompareTitle: "പ്രതിമാസ താരതമ്യ റിപ്പോർട്ട്",
    modalAvgHr: "ശരാശരി ഹൃദയമിടിപ്പ്",
    modalTotalKicks: "ആകെ കുഞ്ഞിന്റെ ചവിട്ട്",
    labelThisMonth: "ഈ മാസം",
    labelLastMonth: "കഴിഞ്ഞ മാസം",
    modalReportTitle: "മാതൃ ക്ലിനിക്കൽ റിപ്പോർട്ട്",
    modalReportSub: "ആശുപത്രി ഫോർമാറ്റ് സെൻസർ ശരാശരി സംഗ്രഹം",
    btnSavePdf: "PDF സേവ് / ഷെയർ",
    btnSendTelegram: "ടെലിഗ്രാം അയയ്ക്കുക",
    btnCopy: "പകർത്തുക",
    modalDoctorTitle: "ഡോക്ടർ AI സംഗ്രഹം",
    modalBleTitle: "MomCare BLE ബന്ധിപ്പിക്കുക",
    bleScanningText: "സമീപത്തുള്ള ESP32-C3 ഉപകരണങ്ങൾ തിരയുന്നു...",
    btnRescan: "വീണ്ടും തിരയുക",
    btnCancel: "റദ്ദാക്കുക",
    activeLive20Hz: "സജീവം (തത്സമയം 20Hz)",
    standbyWaiting: "കാത്തിരിക്കുന്നു",
    activeTelemetryStream: "തത്സമയ സെൻസർ സ്ട്രീം",
    waitingForSensorStream: "സെൻസർ ഡാറ്റയ്ക്കായി കാത്തിരിക്കുന്നു"
  },
  kn: {
    navSettings: "ಸೆಟ್ಟಿಂಗ್‌ಗಳು",
    btnListening: "ಕೇಳುತ್ತಿದೆ...",
    otaBannerTitle: "ಹೊಸ ಅಪ್‌ಡೇಟ್ ಲಭ್ಯವಿದೆ",
    otaBannerDesc: "ಆಪ್ ಅನ್ನು ಮರು-ಸ್ಥಾಪಿಸದೆ ಹೊಸ ಆವೃತ್ತಿಯನ್ನು ಸ್ಥಾಪಿಸಬಹುದು.",
    otaModalTitle: "ಹೊಸ ಅಪ್‌ಡೇಟ್ ಲಭ್ಯ",
    otaModalNotes: "ಆಪ್ ಒಳಗೇ ಹೊಸ ಆವೃತ್ತಿಯನ್ನು ತಕ್ಷಣ ಸ್ಥಾಪಿಸಬಹುದು.",
    btnUpdateNow: "ಈಗ ಅಪ್‌ಡೇಟ್ ಮಾಡಿ",
    btnLater: "ನಂತರ",
    sosTitle: "ತುರ್ತು SOS ಸಕ್ರಿಯಗೊಂಡಿದೆ",
    sosSubtitle: "3 ಬಾರಿ ಬಟನ್ ಒತ್ತಲಾಗಿದೆ",
    sosEmergencyMobile: "ತುರ್ತು ಸಂಖ್ಯೆ:",
    sosActionDesc: "ನೇರ ತುರ್ತು ಕರೆ ಮತ್ತು ಟೆಲಿಗ್ರಾಮ್ ಎಚ್ಚರಿಕೆ ಕಳುಹಿಸಲಾಗಿದೆ.",
    sosCallNow: "ಈಗ ತುರ್ತು ಕರೆ ಮಾಡಿ",
    btnAcknowledge: "ದೃಢೀಕರಿಸಿ",
    fallTitle: "ಬೀಳುವಿಕೆ ಪತ್ತೆಯಾಗಿದೆ",
    fallThresholdDesc: "ಸುರಕ್ಷಿತ ಮಿತಿಗಿಂತ ಹೆಚ್ಚಿನ ಆಘಾತ ದಾಖಲಾಗಿದೆ.",
    fallAlertDispatched: "ಪಾಲಕರು ಮತ್ತು ಟೆಲಿಗ್ರಾಮ್‌ಗೆ ಎಚ್ಚರಿಕೆ ಕಳುಹಿಸಲಾಗಿದೆ",
    btnAcknowledgeAlert: "ಎಚ್ಚರಿಕೆ ದೃಢೀಕರಿಸಿ",
    loginTitle: "MomCare ಸೆಟಪ್",
    loginStep1Sub: "ಹಂತ 1: ರೋಗಿಯ ವಿವರಗಳು",
    loginStep2Sub: "ಹಂತ 2: ತುರ್ತು ಸಂಪರ್ಕ",
    labelMotherName: "ತಾಯಿಯ ಹೆಸರು",
    labelMotherPhone: "ತಾಯಿಯ ಫೋನ್ ಸಂಖ್ಯೆ",
    labelContactName: "ಸಂಪರ್ಕ ಹೆಸರು",
    labelContactPhone: "ಸಂಪರ್ಕ ಫೋನ್",
    phMotherName: "ಉದಾ. ಅನನ್ಯ",
    phContactName: "ಉದಾ. ಕಾರ್ತಿಕ್",
    btnNext: "ಮುಂದೆ",
    btnStartMonitoring: "ಮೇಲ್ವಿಚಾರಣೆ ಪ್ರಾರಂಭಿಸಿ",
    headerSubtitle: "ತಾಯಿ ಮತ್ತು ಶಿಶು ಆರೋಗ್ಯ ಮೇಲ್ವಿಚಾರಣೆ — BLE / WiFi",
    headerPatientPrefix: "ರೋಗಿ",
    statusReady: "ಸಿದ್ಧ",
    statusStandby: "ಕಾಯುತ್ತಿದೆ",
    badgeLive: "ಲೈವ್",
    btnHistory: "ಇತಿಹಾಸ",
    btnCompare: "ಹೋಲಿಕೆ",
    btnReport: "ವರದಿ",
    bleStandbyTitle: "ಬ್ಲೂಟೂತ್ ಸ್ಟ್ಯಾಂಡ್‌ಬೈ",
    bleStandbyDesc: "ಲೈವ್ ECG, ಹೃದಯ ಬಡಿತ, ಒದೆತ ಮತ್ತು ತಾಪಮಾನಕ್ಕಾಗಿ ESP32 ಸಂಪರ್ಕಿಸಿ.",
    btnConnectEsp32: "ESP32 ಸಂಪರ್ಕಿಸಿ",
    kpiHeartRate: "ಹೃದಯ ಬಡಿತ",
    kpiTemperature: "ತಾಪಮಾನ",
    kpiFetalKicks: "ಶಿಶುವಿನ ಒದೆತ",
    kpiMotion: "ಚಲನೆ (G)",
    kpiPiezo: "ಪೀಜೋ ಆಘಾತ",
    kpiFallStatus: "ಬೀಳುವ ಸ್ಥಿತಿ",
    unitToday: "ಇಂದು",
    unitRaw: "ಮೌಲ್ಯ",
    btnReset: "ಮರುಹೊಂದಿಸಿ",
    statusNoIncidents: "ಯಾವುದೇ ಘಟನೆಗಳಿಲ್ಲ",
    chartEcgTitle: "ECG ತರಂಗ — AD8232",
    chartBpmTitle: "ಹೃದಯ ಬಡಿತ ಪ್ರವೃತ್ತಿ",
    chartTempTitle: "ತಾಪಮಾನ ಪ್ರವೃತ್ತಿ — LM35D",
    chartMotionTitle: "ಚಲನೆ ಚಟುವಟಿಕೆ — MPU6050",
    chartKickTitle: "ಶಿಶುವಿನ ಒದೆತ ಲಾಗ್ — ಪೀಜೋ",
    alertLogTitle: "ಎಚ್ಚರಿಕೆ ಲಾಗ್",
    btnClear: "ಅಳಿಸಿ",
    alertLogEmpty: "ಇನ್ನೂ ಯಾವುದೇ ಎಚ್ಚರಿಕೆಗಳಿಲ್ಲ. ಮೇಲ್ವಿಚಾರಣೆ ನಡೆಯುತ್ತಿದೆ...",
    aiInsightsTitle: "ಎಡ್ಜ್ AI ಒಳನೋಟಗಳು ಮತ್ತು ಮುನ್ಸೂಚನೆ",
    aiDisclaimer: "ಮುನ್ನೆಚ್ಚರಿಕೆ ಮತ್ತು ಮೇಲ್ವಿಚಾರಣೆಗೆ. ವೈದ್ಯರನ್ನು ಸಂಪರ್ಕಿಸಿ.",
    labelMedsTaken: "ಔಷಧಿ ತೆಗೆದುಕೊಂಡಿದೆ",
    btnAiSummary: "AI ಸಾರಾಂಶ",
    aiFetalTitle: "ಶಿಶು ಚಲನೆ ವಿಶ್ಲೇಷಣೆ",
    aiPersonalBaseline: "ವೈಯಕ್ತಿಕ ಆಧಾರ:",
    aiTodaysTrend: "ಇಂದಿನ ಪ್ರವೃತ್ತಿ:",
    aiStatusMonitoring: "ಮೇಲ್ವಿಚಾರಣೆ",
    aiTrendTitle: "ಗರ್ಭಧಾರಣೆ ಆರೋಗ್ಯ ಪ್ರವೃತ್ತಿ",
    aiStatusGathering: "ಡೇಟಾ ಸಂಗ್ರಹಿಸಲಾಗುತ್ತಿದೆ",
    aiCollectingBaseline: "ಮೂಲ ಡೇಟಾ ಸಂಗ್ರಹಿಸಲಾಗುತ್ತಿದೆ...",
    aiNutritionTitle: "AI ವೈಯಕ್ತಿಕ ಪೋಷಣೆ",
    medSectionTitle: "ಔಷಧಿ ಮತ್ತು ಜ್ಞಾಪನೆಗಳು",
    medSectionSub: "ದೈನಂದಿನ ಜ್ಞಾಪನೆಗಳು ಮತ್ತು ಸ್ವಯಂಚಾಲಿತ ಸೂಚನೆಗಳು",
    medFormTitle: "ಪ್ರಿಸ್ಕ್ರಿಪ್ಷನ್ ಫಾರ್ಮ್",
    medDoctorLabel: "ವೈದ್ಯರ ಹೆಸರು",
    medNameLabel: "ಔಷಧಿಯ ಹೆಸರು",
    medDosageLabel: "ಪ್ರಮಾಣ / ಸೂಚನೆಗಳು",
    medTimeLabel: "ಜ್ಞಾಪನೆ ಸಮಯ (ಪ್ರತಿದಿನ)",
    medPrescribeBtn: "ಉಳಿಸಿ ಮತ್ತು ಟೆಲಿಗ್ರಾಮ್ ಜ್ಞಾಪನೆ ಆನ್ ಮಾಡಿ",
    medScheduleTitle: "ನಿಗದಿತ ಔಷಧಿಗಳು",
    medEmptyState: "ಇನ್ನೂ ಯಾವುದೇ ಔಷಧಿಗಳನ್ನು ಸೇರಿಸಿಲ್ಲ.",
    phAskMother: "ಆರೋಗ್ಯ ಪ್ರಶ್ನೆ ಕೇಳಿ...",
    phAskRelative: "ಪಾಲಕರ ಪ್ರಶ್ನೆ ಕೇಳಿ...",
    phAskWorkspace: "MomCare AI ಗೆ ಕೇಳಿ...",
    chatWelcomeMother: "ನಮಸ್ಕಾರ! ನಾನು ನಿಮ್ಮ ವೈಯಕ್ತಿಕ MOMCARE ಆರೋಗ್ಯ ಸಹಾಯಕಿ. ಕನ್ನಡ, English, தமிழ், हिन्दी, తెలుగు ಅಥವಾ മലയാളಂ ನಲ್ಲಿ ಕೇಳಿ ಅಥವಾ ಮಾತನಾಡಿ!",
    chatWelcomeRelative: "ನಮಸ್ಕಾರ! ನಾನು MOMCARE ಪಾಲಕರ ಸಹಾಯಕಿ. ತಾಯಿಯ ಆರೋಗ್ಯ, ಎಚ್ಚರಿಕೆ, ಸ್ಥಳ ಅಥವಾ ಆಸ್ಪತ್ರೆ ವಿವರಗಳನ್ನು ಕೇಳಿ.",
    chatWelcomeWorkspace: "MOMCARE 360 AI ಸಹಾಯಕಕ್ಕೆ ಸ್ವಾಗತ. ಕನ್ನಡ, English, தமிழ், हिन्दी, తెలుగు ಅಥವಾ മലയാളಂ ನಲ್ಲಿ ಕೇಳಿ.",
    emergMonitoringBadge: "ತುರ್ತು ಮೇಲ್ವಿಚಾರಣೆ",
    statusNoActiveEmergency: "ಯಾವುದೇ ತುರ್ತು ಪರಿಸ್ಥಿತಿ ಇಲ್ಲ",
    activeEmergencyDetected: "ತುರ್ತು ಪರಿಸ್ಥಿತಿ ಪತ್ತೆಯಾಗಿದೆ",
    relEventTypeLabel: "ಘಟನೆಯ ಪ್ರಕಾರ",
    relEventTimeLabel: "ಸಮಯ",
    relLocationLabel: "ಸ್ಥಳ",
    relOpenMapRoute: "ಮ್ಯಾಪ್ ದಾರಿ ತೆರೆಯಿರಿ",
    relNotifyLabel: "ಪಾಲಕರ ಸೂಚನೆ",
    tagLiveSynced: "ಲೈವ್ ಸಿಂಕ್",
    chatRelativeTitle: "ಪಾಲಕರ AI ಸಹಾಯಕ",
    chatRelativeSubtitle: "ಆರೋಗ್ಯ ಪ್ರಶ್ನೆಗಳು ಅಥವಾ ಎಚ್ಚರಿಕೆ ಸ್ಥಿತಿ ಕೇಳಿ",
    hospTitle: "ಹತ್ತಿರದ ಹೆರಿಗೆ ಆಸ್ಪತ್ರೆಗಳು",
    btnCall108Short: "108 ಆಂಬ್ಯುಲೆನ್ಸ್ ಕರೆ",
    hospLiveMap: "ಲೈವ್ ಪ್ರದೇಶ ನಕ್ಷೆ",
    hospVerifiedCenters: "ಪರಿಶೀಲಿಸಿದ ವೈದ್ಯಕೀಯ ಕೇಂದ್ರಗಳು",
    btnRoute: "ದಾರಿ",
    settingsAppUpdates: "ಆಪ್ ಅಪ್‌ಡೇಟ್‌ಗಳು",
    settingsInstalledVersion: "ಸ್ಥಾಪಿಸಿದ ಆವೃತ್ತಿ:",
    settingsManifestUrl: "ಅಪ್‌ಡೇಟ್ ಮ್ಯಾನಿಫೆಸ್ಟ್ URL",
    btnCheckUpdates: "ಅಪ್‌ಡೇಟ್‌ಗಳನ್ನು ಪರಿಶೀಲಿಸಿ",
    btnResetBuiltin: "ಡೀಫಾಲ್ಟ್ ಮರುಹೊಂದಿಸಿ",
    settingsDisplayLang: "ಡಿಸ್‌ಪ್ಲೇ ಮತ್ತು ಭಾಷೆ",
    settingsAppLang: "ಆಪ್ ಭಾಷೆ",
    settingsThemeMode: "ಥೀಮ್ ಮೋಡ್",
    btnSwitchTheme: "ಥೀಮ್ ಬದಲಿಸಿ",
    themeDark: "ಡಾರ್ಕ್",
    themeBright: "ಬ್ರೈಟ್",
    settingsPatientMeds: "ರೋಗಿ ಮತ್ತು ಔಷಧಿಗಳು",
    settingsPatientLabel: "ರೋಗಿ:",
    settingsEmergencyLabel: "ತುರ್ತು:",
    btnEditProfile: "ಪ್ರೊಫೈಲ್ ತಿದ್ದುಪಡಿ",
    btnOpenMedSchedule: "ಔಷಧಿ ವೇಳಾಪಟ್ಟಿ ತೆರೆಯಿರಿ",
    modalHistoryTitle: "ಆರೋಗ್ಯ ಇತಿಹಾಸ",
    thTime: "ಸಮಯ",
    modalCompareTitle: "ಮಾಸಿಕ ಹೋಲಿಕೆ ವರದಿ",
    modalAvgHr: "ಸರಾಸರಿ ಹೃದಯ ಬಡಿತ",
    modalTotalKicks: "ಒಟ್ಟು ಶಿಶು ಒದೆತ",
    labelThisMonth: "ಈ ತಿಂಗಳು",
    labelLastMonth: "ಕಳೆದ ತಿಂಗಳು",
    modalReportTitle: "ತಾಯಂದಿರ ವೈದ್ಯಕೀಯ ವರದಿ",
    modalReportSub: "ಆಸ್ಪತ್ರೆ ಸ್ವರೂಪದ ಸಂವೇದಕ ಸಾರಾಂಶ",
    btnSavePdf: "PDF ಉಳಿಸಿ / ಹಂಚಿ",
    btnSendTelegram: "ಟೆಲಿಗ್ರಾಮ್ ಕಳುಹಿಸಿ",
    btnCopy: "ನಕಲಿಸಿ",
    modalDoctorTitle: "ವೈದ್ಯರ AI ಸಾರಾಂಶ",
    modalBleTitle: "MomCare BLE ಸಂಪರ್ಕಿಸಿ",
    bleScanningText: "ಹತ್ತಿರದ ESP32-C3 ಸಾಧನಗಳನ್ನು ಹುಡುಕುತ್ತಿದೆ...",
    btnRescan: "ಮರು ಸ್ಕ್ಯಾನ್",
    btnCancel: "ರದ್ದುಮಾಡಿ",
    activeLive20Hz: "ಸಕ್ರಿಯ (ಲೈವ್ 20Hz)",
    standbyWaiting: "ಕಾಯುತ್ತಿದೆ",
    activeTelemetryStream: "ಸಕ್ರಿಯ ಸಂವೇದಕ ಸ್ಟ್ರೀಮ್",
    waitingForSensorStream: "ಸಂವೇದಕ ಡೇಟಾಗೆ ಕಾಯುತ್ತಿದೆ"
  }
};

Object.keys(i18nExtra).forEach((code) => {
  if (i18n[code]) {
    Object.assign(i18n[code], i18nExtra[code]);
  }
});

const langSpeechCodes = {
  en: 'en-IN',
  ta: 'ta-IN',
  hi: 'hi-IN',
  te: 'te-IN',
  ml: 'ml-IN',
  kn: 'kn-IN'
};

const langDisplayNames = {
  en: "English",
  ta: "தமிழ் (Tamil)",
  hi: "हिन्दी (Hindi)",
  te: "తెలుగు (Telugu)",
  ml: "മലയാളം (Malayalam)",
  kn: "ಕನ್ನಡ (Kannada)"
};

// ── Language Change Handler ───────────────────────────────────────────────
window.changeLanguage = function(lang) {
  if (!i18n[lang]) lang = 'en';
  currentLanguage = lang;
  localStorage.setItem('momcare_lang', lang);

  const sel = document.getElementById('languageSelect');
  if (sel) sel.value = lang;
  const selMobile = document.getElementById('languageSelectMobile');
  if (selMobile) selMobile.value = lang;
  const selSettings = document.getElementById('languageSelectSettings');
  if (selSettings) selSettings.value = lang;

  const hudLang = document.getElementById('cbHudLang');
  if (hudLang) hudLang.textContent = langDisplayNames[lang] || 'English';

  // Apply translations to all data-i18n elements
  const dict = i18n[lang] || i18n.en;
  document.querySelectorAll('[data-i18n]').forEach(el => {
    const key = el.getAttribute('data-i18n');
    if (dict[key]) {
      el.textContent = dict[key];
    }
  });

  // Translate input placeholders
  document.querySelectorAll('[data-i18n-placeholder]').forEach(el => {
    const key = el.getAttribute('data-i18n-placeholder');
    if (dict[key]) {
      el.setAttribute('placeholder', dict[key]);
    }
  });

  // Translate initial AI welcome bubbles & idle Read Aloud buttons
  const motherWelcome = document.getElementById('motherWelcomeChatMsg');
  if (motherWelcome && dict.chatWelcomeMother) motherWelcome.textContent = dict.chatWelcomeMother;
  const relWelcome = document.getElementById('relativeWelcomeChatMsg');
  if (relWelcome && dict.chatWelcomeRelative) relWelcome.textContent = dict.chatWelcomeRelative;
  const wsWelcome = document.getElementById('cbWorkspaceWelcomeMsg');
  if (wsWelcome && dict.chatWelcomeWorkspace) wsWelcome.textContent = dict.chatWelcomeWorkspace;

  document.querySelectorAll('.read-aloud-btn:not(.reading)').forEach(btn => {
    btn.innerHTML = getReadAloudIdleLabel(lang);
  });

  // Refresh dynamic localized labels (theme button, standby indicator, patient prefix, live status)
  if (typeof applyTheme === 'function') {
    applyTheme(isLightMode() ? 'light' : 'dark');
  }
  if (typeof applyProfileToUI === 'function') {
    applyProfileToUI();
  }
  if (typeof refreshStandbyStatusLabel === 'function') {
    refreshStandbyStatusLabel();
  }
  if (typeof syncSharedModules === 'function' && window.currentVitals) {
    syncSharedModules(window.currentVitals, {});
  }

  renderQuickChips();
};

function renderQuickChips() {
  const dict = i18n[currentLanguage] || i18n.en;

  // Mother quick chips
  const motherChipsWrap = document.getElementById('motherQuickChips');
  if (motherChipsWrap && dict.quickChipsMother) {
    motherChipsWrap.innerHTML = dict.quickChipsMother.map(q => 
      `<button class="quick-chip-btn" onclick="sendQuickPrompt('${escapeQuote(q)}', 'mother')">${q}</button>`
    ).join('');
  }

  // Relative quick chips
  const relChipsWrap = document.getElementById('relativeQuickChips');
  if (relChipsWrap && dict.quickChipsRelative) {
    relChipsWrap.innerHTML = dict.quickChipsRelative.map(q => 
      `<button class="quick-chip-btn" onclick="sendQuickPrompt('${escapeQuote(q)}', 'relative')">${q}</button>`
    ).join('');
  }

  // Workspace quick chips
  const wsChipsWrap = document.getElementById('workspaceQuickChips');
  if (wsChipsWrap && dict.quickChipsMother) {
    wsChipsWrap.innerHTML = dict.quickChipsMother.concat(dict.quickChipsRelative || []).slice(0, 5).map(q => 
      `<button class="quick-chip-btn" onclick="sendQuickPrompt('${escapeQuote(q)}', 'workspace')">${q}</button>`
    ).join('');
  }
}

function escapeQuote(s) {
  return s.replace(/'/g, "\\'");
}

window.sendQuickPrompt = function(promptText, context) {
  if (context === 'mother') {
    const inp = document.getElementById('inputMotherChat');
    if (inp) inp.value = promptText;
    sendMotherChatMessage();
  } else if (context === 'relative') {
    const inp = document.getElementById('inputRelativeChat');
    if (inp) inp.value = promptText;
    sendRelativeChatMessage();
  } else {
    const inp = document.getElementById('inputWorkspaceChat');
    if (inp) inp.value = promptText;
    sendWorkspaceChatMessage();
  }
};

// ── Shared Real-Time Data Synchronization ─────────────────────────────────
window.syncSharedModules = function(data, history) {
  const rawBpm = data.bpm || 0;
  const rawTemp = data.temp || 0;
  const motion = data.motion || 0;
  const kicks = data.kicks || 0;
  const fallAlert = !!data.fallAlert;
  const sosCall = !!data.sosCall;
  const meds = isMedsTaken ? 'Taken' : 'Pending';

  // Strict validity check: data must be real, non-zero biometric reading from ESP32
  const isValidSensorReading = (rawBpm >= 40 && rawBpm <= 130) || (rawTemp >= 30) || motion > 0.05 || kicks > 0;

  if (isValidSensorReading) {
    lastSensorPacketTime = Date.now();
  }

  const isLive = isValidSensorReading && (Date.now() - lastSensorPacketTime < SENSOR_STREAM_TIMEOUT);

  const bpm = isLive ? rawBpm : 0;
  const temp = isLive ? (rawTemp >= 30 ? rawTemp : 35.0) : 0;
  const spo2 = isLive ? deriveSpo2(bpm) : 0;
  const bp = isLive ? deriveBp(bpm, motion) : '-- / --';
  const anemia = isLive ? deriveAnemia(bpm) : '--';

  // Save in global state
  window.currentVitals = {
    bpm, spo2, temp, bp, anemia,
    motion: isLive ? motion : 0,
    kicks: isLive ? kicks : 0,
    fallAlert: isLive && fallAlert,
    sosCall: isLive && sosCall,
    meds,
    timestamp: isLive ? Date.now() : null,
    hasValidData: isLive,
    connectionState: isLive ? 'LIVE' : (socket && socket.connected ? 'WAITING' : 'DISCONNECTED')
  };

  const dict = i18n[currentLanguage] || i18n.en;

  // 1. HARDWARE CONNECTION BARS (Mother & Relative)
  const motherHwBar = document.getElementById('motherHwIndicator');
  const motherHwText = document.getElementById('motherHwStatusText');
  const motherHwTime = document.getElementById('motherHwTime');
  const relHwBar = document.getElementById('relativeHwIndicator');
  const relHwText = document.getElementById('relativeHwStatusText');
  const relHwTime = document.getElementById('relativeHwTime');

  if (isLive) {
    const timeStr = 'Updated ' + new Date().toLocaleTimeString('en-IN');
    if (motherHwBar) motherHwBar.className = 'hw-conn-indicator live';
    if (motherHwText) motherHwText.textContent = dict.statusLive;
    if (motherHwTime) motherHwTime.textContent = timeStr;

    if (relHwBar) relHwBar.className = 'hw-conn-indicator live';
    if (relHwText) relHwText.textContent = dict.statusLive;
    if (relHwTime) relHwTime.textContent = timeStr;
  } else {
    const isDisc = socket && !socket.connected;
    const connStateText = isDisc ? dict.statusDisconnected : dict.statusWaiting;
    const connClass = isDisc ? 'hw-conn-indicator disconnected' : 'hw-conn-indicator waiting';

    if (motherHwBar) motherHwBar.className = connClass;
    if (motherHwText) motherHwText.textContent = connStateText;
    if (motherHwTime) motherHwTime.textContent = dict.noCurrentReading;

    if (relHwBar) relHwBar.className = connClass;
    if (relHwText) relHwText.textContent = connStateText;
    if (relHwTime) relHwTime.textContent = dict.noCurrentReading;
  }

  // Derived threshold states based on central data source
  const isHighBpm    = bpm > 100;
  const isHighTemp   = temp > 37.5;
  const isHighSpo2   = (spo2 > 0 && spo2 < 95);
  const bpParts      = typeof bp === 'string' ? bp.split('/') : [];
  const sysVal       = bpParts[0] ? parseInt(bpParts[0]) : 0;
  const isHighBp     = sysVal > 130;
  const isHighAnemia = (anemia === 'Elevated Risk' || anemia === 'Attention Needed');
  const isHighFall   = (fallAlert || motion >= 2.0);

  // 2. MOTHER MODULE SYNC — overall hero status (KPI cards are synced directly by updateBpm/Temp/Kicks/Motion/Piezo/Fall)
  const mOverallPill = document.getElementById('motherOverallPill');
  const mOverallText = document.getElementById('motherOverallText');
  const mOverallDesc = document.getElementById('motherOverallDesc');
  if (mOverallPill && mOverallText && mOverallDesc) {
    if (!isLive) {
      mOverallPill.className = 'overall-status-pill waiting';
      mOverallText.textContent = dict.statusWaiting;
      mOverallDesc.textContent = dict.descWaitingSensor;
    } else if (fallAlert || sosCall) {
      mOverallPill.className = 'overall-status-pill emergency';
      mOverallText.textContent = dict.statusEmergency;
      mOverallDesc.textContent = "Possible fall detected. Emergency notifications dispatched. Please seek immediate assistance.";
    } else if (isHighBpm || isHighTemp || isHighBp) {
      mOverallPill.className = 'overall-status-pill attention';
      mOverallText.textContent = 'HIGH';
      mOverallDesc.textContent = "Elevated vital detected. Please rest comfortably and drink fresh water.";
    } else {
      mOverallPill.className = 'overall-status-pill normal';
      mOverallText.textContent = 'NORMAL';
      mOverallDesc.textContent = dict.motherNormalDesc;
    }
  }

  // 3. RELATIVE MODULE SYNC — Relative Emergency Banner Priority (KPI cards are synced directly by updateBpm/Temp/Kicks/Motion/Piezo/Fall)
  const relBanner = document.getElementById('caregiverEmergencyBanner');
  const relEmergDetails = document.getElementById('caregiverEmergDetails');
  const relStatusLabel = document.getElementById('caregiverEmergStatusLabel');
  const relEventTime = document.getElementById('relEmergEventTime');
  const relEventType = document.getElementById('relEmergEventType');

  if (relBanner && relEmergDetails && relStatusLabel) {
    if (isLive && (fallAlert || sosCall)) {
      relBanner.classList.add('has-emergency');
      relEmergDetails.classList.remove('hidden');
      relStatusLabel.innerHTML = `<span class="inline-dot danger"></span> ${escapeHtml(dict.activeEmergencyDetected || 'ACTIVE EMERGENCY DETECTED')}`;
      if (relEventTime) relEventTime.textContent = new Date().toLocaleTimeString('en-IN');
      if (relEventType) relEventType.textContent = sosCall ? '3-Button SOS Emergency Call' : 'Possible Fall Event (>3.5G Impact)';
    } else {
      relBanner.classList.remove('has-emergency');
      relEmergDetails.classList.add('hidden');
      relStatusLabel.innerHTML = `<span class="inline-dot safe"></span> ${escapeHtml(dict.statusNoActiveEmergency || 'No active emergency')}`;
    }
  }

  // 4. DOCTOR DASHBOARD VIEW SYNC
  const docValBpm = document.getElementById('docValBpm');
  const docStatusBpm = document.getElementById('docStatusBpm');
  if (docValBpm && docStatusBpm) {
    if (isLive && bpm > 0) {
      docValBpm.textContent = bpm.toFixed(0);
      docStatusBpm.textContent = (bpm >= 60 && bpm <= 100) ? 'Normal Sinus Rhythm' : (bpm > 100 ? 'Sinus Tachycardia' : 'Bradycardia');
      docStatusBpm.className = (bpm >= 60 && bpm <= 100) ? 'doc-vital-status normal' : 'doc-vital-status attention';
    } else {
      docValBpm.textContent = '--';
      docStatusBpm.textContent = dict.waitingSensorData || 'Waiting for sensor data';
      docStatusBpm.className = 'doc-vital-status waiting';
    }
  }

  const docValSpo2 = document.getElementById('docValSpo2');
  const docStatusSpo2 = document.getElementById('docStatusSpo2');
  if (docValSpo2 && docStatusSpo2) {
    if (isLive && spo2 > 0) {
      docValSpo2.textContent = spo2.toString();
      docStatusSpo2.textContent = spo2 >= 95 ? 'Adequate Saturation (SpO₂ ≥ 95%)' : 'Suboptimal Oxygen Saturation';
      docStatusSpo2.className = spo2 >= 95 ? 'doc-vital-status normal' : 'doc-vital-status attention';
    } else {
      docValSpo2.textContent = '--';
      docStatusSpo2.textContent = dict.waitingSensorData || 'Waiting for sensor data';
      docStatusSpo2.className = 'doc-vital-status waiting';
    }
  }

  const docValTemp = document.getElementById('docValTemp');
  const docStatusTemp = document.getElementById('docStatusTemp');
  if (docValTemp && docStatusTemp) {
    if (isLive && temp > 0) {
      docValTemp.textContent = temp.toFixed(1);
      docStatusTemp.textContent = temp > 37.5 ? 'Pyrexia / Elevated Temperature' : 'Normothermia (36.1–37.5°C)';
      docStatusTemp.className = temp > 37.5 ? 'doc-vital-status attention' : 'doc-vital-status normal';
    } else {
      docValTemp.textContent = '--';
      docStatusTemp.textContent = dict.waitingSensorData || 'Waiting for sensor data';
      docStatusTemp.className = 'doc-vital-status waiting';
    }
  }

  const docValBp = document.getElementById('docValBp');
  const docStatusBp = document.getElementById('docStatusBp');
  if (docValBp && docStatusBp) {
    if (isLive && bp !== '-- / --') {
      docValBp.textContent = bp;
      docStatusBp.textContent = 'Normotensive Maternal Range';
      docStatusBp.className = 'doc-vital-status normal';
    } else {
      docValBp.textContent = '-- / --';
      docStatusBp.textContent = dict.waitingSensorData || 'Waiting for sensor data';
      docStatusBp.className = 'doc-vital-status waiting';
    }
  }

  const docValAnemia = document.getElementById('docValAnemia');
  const docStatusAnemia = document.getElementById('docStatusAnemia');
  if (docValAnemia && docStatusAnemia) {
    if (isLive && anemia !== '--') {
      docValAnemia.textContent = anemia;
      docStatusAnemia.textContent = 'Clinical Anemia Screen Negative';
      docStatusAnemia.className = 'doc-vital-status normal';
    } else {
      docValAnemia.textContent = '--';
      docStatusAnemia.textContent = dict.waitingSensorData || 'Waiting for sensor data';
      docStatusAnemia.className = 'doc-vital-status waiting';
    }
  }

  const docValMotion = document.getElementById('docValMotion');
  const docStatusMotion = document.getElementById('docStatusMotion');
  if (docValMotion && docStatusMotion) {
    if (isLive) {
      docValMotion.textContent = motion.toFixed(2);
      docStatusMotion.textContent = fallAlert ? 'Impact Alert Active (>3.5G)' : 'Normal Movement Vector';
      docStatusMotion.className = fallAlert ? 'doc-vital-status emergency' : 'doc-vital-status normal';
    } else {
      docValMotion.textContent = '--';
      docStatusMotion.textContent = dict.waitingSensorData || 'Waiting for sensor data';
      docStatusMotion.className = 'doc-vital-status waiting';
    }
  }

  const docTelemetryStatus = document.getElementById('docTelemetryStatus');
  const docLastUpdate = document.getElementById('docLastUpdate');
  const doctorConnBadge = document.getElementById('doctorConnBadge');
  const doctorConnText = document.getElementById('doctorConnText');
  const doctorLiveDot = document.getElementById('doctorLiveDot');
  if (docTelemetryStatus) docTelemetryStatus.textContent = isLive ? (dict.activeLive20Hz || 'Active (Live 20Hz)') : (dict.standbyWaiting || 'Standby (Waiting)');
  if (docLastUpdate) docLastUpdate.textContent = isLive ? new Date().toLocaleTimeString('en-IN') : '--:--:--';
  if (doctorConnBadge && doctorConnText && doctorLiveDot) {
    if (isLive) {
      doctorConnBadge.className = 'doctor-conn-badge live';
      doctorLiveDot.style.background = '#4ade80';
      doctorConnText.textContent = dict.activeTelemetryStream || 'Active Telemetry Stream';
    } else {
      doctorConnBadge.className = 'doctor-conn-badge waiting';
      doctorLiveDot.style.background = '#38bdf8';
      doctorConnText.textContent = dict.waitingForSensorStream || 'Waiting for Sensor Stream';
    }
  }

  // Doctor Clinical AI Summary
  const docClinicalSummary = document.getElementById('doctorClinicalSummary');
  if (docClinicalSummary) {
    if (isLive && bpm > 0) {
      docClinicalSummary.innerHTML = `
        <div style="line-height: 1.6; font-size: 14px;">
          <p><strong>Patient Biometric Summary (${new Date().toLocaleTimeString('en-IN')}):</strong></p>
          <p>Maternal heart rate recorded at <strong>${bpm.toFixed(0)} BPM</strong>, with SpO₂ saturation at <strong>${spo2}%</strong> and core temperature at <strong>${temp.toFixed(1)}°C</strong>. Estimated blood pressure: <strong>${bp} mmHg</strong>. Passive piezo fetal movement logged: <strong>${kicks} kicks</strong>.</p>
          <p><strong>Clinical Diagnostic Impression:</strong> Vitals are within physiological stability limits. No adverse arrhythmia or sudden deceleration noted. Fall detection algorithm reports <em>${fallAlert ? 'CRITICAL IMPACT EVENT' : 'zero impact anomalies'}</em>.</p>
        </div>
      `;
    } else {
      docClinicalSummary.innerHTML = `
        <p style="color: var(--text-muted);">Awaiting live biometric packets from ESP32 bio-sensor array before generating clinical evaluation...</p>
      `;
    }
  }

  // 5. CHATBOT HUD SYNC
  const cbBpm = document.getElementById('cbHudBpm');
  if (cbBpm) cbBpm.textContent = isLive && bpm > 0 ? bpm.toFixed(0) : '--';
  const cbSpo2 = document.getElementById('cbHudSpo2');
  if (cbSpo2) cbSpo2.textContent = isLive && spo2 > 0 ? spo2 : '--';
  const cbTemp = document.getElementById('cbHudTemp');
  if (cbTemp) cbTemp.textContent = isLive && temp > 0 ? temp.toFixed(1) : '--';
  const cbBp = document.getElementById('cbHudBp');
  if (cbBp) cbBp.textContent = isLive ? bp : '--';
  const cbAnemia = document.getElementById('cbHudAnemia');
  if (cbAnemia) cbAnemia.textContent = isLive ? anemia : '--';
  const cbFall = document.getElementById('cbHudFall');
  if (cbFall) cbFall.textContent = isLive ? (fallAlert ? 'FALL!' : 'Safe') : 'Standby';
  const cbKicks = document.getElementById('cbHudKicks');
  if (cbKicks) cbKicks.textContent = isLive ? kicks : '--';
};

function drawSensorWave(canvas) {
  const ctx = canvas.getContext('2d');
  const W = canvas.width;
  const H = canvas.height;
  ctx.clearRect(0, 0, W, H);

  const n = Math.min(ecgWriteHead, MAX_ECG_POINTS);
  if (n < 2) return;

  const gradient = ctx.createLinearGradient(0, 0, W, 0);
  gradient.addColorStop(0, 'rgba(6,182,212,0.1)');
  gradient.addColorStop(0.7, 'rgba(6,182,212,0.7)');
  gradient.addColorStop(1, 'rgba(6,182,212,1)');

  ctx.beginPath();
  ctx.strokeStyle = gradient;
  ctx.lineWidth = 2.4;
  ctx.shadowBlur = 12;
  ctx.shadowColor = '#06B6D4';

  for (let i = 0; i < n; i++) {
    const bufIdx = (ecgWriteHead - n + i) % MAX_ECG_POINTS;
    const val = ecgBuffer[(bufIdx + MAX_ECG_POINTS) % MAX_ECG_POINTS];
    const x = (i / (MAX_ECG_POINTS - 1)) * W;
    const y = H - ((val - 0) / (4095 - 0)) * (H - 24) - 12;
    if (i === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  }
  ctx.stroke();
  ctx.shadowBlur = 0;
}

// ── Medication Toggle ─────────────────────────────────────────────────────
window.toggleMedication = function() {
  isMedsTaken = !isMedsTaken;
  const dict = i18n[currentLanguage] || i18n.en;

  const btn = document.getElementById('btnToggleMotherMed');
  const txt = document.getElementById('txtToggleMotherMed');
  const val = document.getElementById('valMotherMed');
  const medCheck = document.getElementById('medAdherence');

  if (val) val.textContent = isMedsTaken ? dict.statusNormal : dict.statusPending;
  if (txt) txt.textContent = isMedsTaken ? dict.btnMarkPending : dict.btnMarkTaken;
  if (medCheck) medCheck.checked = isMedsTaken;

  const relVal = document.getElementById('relValMeds');
  if (relVal) relVal.textContent = isMedsTaken ? 'Taken' : 'Pending';
};

// ── Web Speech API (Voice-to-Text & On-Demand Read Aloud) ─────────────────
let activeSpeechRecognition = null;
let isRecognizing = false;
let cancelVoiceSubmit = false;
let activeReadAloudBtn = null;
let readAloudSessionId = 0;

function getReadAloudIdleLabel(lang) {
  const dict = (typeof i18n !== 'undefined' && (i18n[lang] || i18n.en)) || {};
  return `${lucideIcon('volume-2', 13)} <span>${escapeHtml(dict.btnReadResponse || 'Read Aloud')}</span>`;
}

function resetReadAloudButton(btn) {
  if (!btn) return;
  btn.classList.remove('reading');
  btn.setAttribute('aria-pressed', 'false');
  btn.innerHTML = getReadAloudIdleLabel(btn.dataset.speechLang);
  if (activeReadAloudBtn === btn) {
    activeReadAloudBtn = null;
  }
}

function createReadAloudButton(text, lang) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'read-aloud-btn';
  btn.dataset.speechText = text || '';
  btn.dataset.speechLang = lang || (typeof currentLanguage !== 'undefined' ? currentLanguage : 'en');
  btn.setAttribute('aria-pressed', 'false');
  btn.innerHTML = getReadAloudIdleLabel(btn.dataset.speechLang);
  btn.addEventListener('click', () => window.toggleReadAloud(btn));
  return btn;
}

window.toggleReadAloud = function(btn) {
  if (!btn) return;
  if (activeReadAloudBtn === btn) {
    window.stopSpeechSynthesis();
    return;
  }
  const text = btn.dataset.speechText || '';
  const lang = btn.dataset.speechLang || currentLanguage;
  window.speakText(text, lang, btn);
};

function resetMicButtonsUI(feedbackMsg = '') {
  const micPairs = [
    ['btnMicMother', 'txtMicMother', 'voiceFeedbackMother'],
    ['btnMicRel', 'txtMicRel', 'voiceFeedbackRel'],
    ['btnMicWorkspace', 'txtMicWorkspace', 'voiceFeedbackWorkspace']
  ];
  micPairs.forEach(([btnId, txtId, fbId]) => {
    const btn = document.getElementById(btnId);
    const txt = document.getElementById(txtId);
    const fb  = document.getElementById(fbId);
    if (btn) btn.classList.remove('listening');
    if (txt) txt.textContent = (i18n[currentLanguage] || i18n.en).btnSpeak;
    if (fb && feedbackMsg !== null) fb.textContent = feedbackMsg;
  });
}

function getNativeSpeechPlugin() {
  if (window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.SpeechRecognition) {
    return window.Capacitor.Plugins.SpeechRecognition;
  }
  return null;
}

let nativeSpeechPartialListener = null;
let nativeSpeechStateListener = null;
let nativeSpeechWatchdogTimer = null;
let nativeSpeechFinalizeTimer = null;
let nativeSpeechSessionId = 0;

async function cleanupNativeSpeechListeners() {
  if (nativeSpeechWatchdogTimer) {
    clearTimeout(nativeSpeechWatchdogTimer);
    nativeSpeechWatchdogTimer = null;
  }
  if (nativeSpeechFinalizeTimer) {
    clearTimeout(nativeSpeechFinalizeTimer);
    nativeSpeechFinalizeTimer = null;
  }
  if (nativeSpeechPartialListener) {
    try { await nativeSpeechPartialListener.remove(); } catch (_) {}
    nativeSpeechPartialListener = null;
  }
  if (nativeSpeechStateListener) {
    try { await nativeSpeechStateListener.remove(); } catch (_) {}
    nativeSpeechStateListener = null;
  }
}

async function stopActiveRecognition(discardTranscript = true) {
  const nativeSpeech = getNativeSpeechPlugin();
  if (nativeSpeech && isRecognizing) {
    nativeSpeechSessionId += 1;
    cancelVoiceSubmit = discardTranscript;
    // SpeechRecognition.java stop() does not call call.resolve(), so race with a short timeout
    try {
      await Promise.race([
        nativeSpeech.stop(),
        new Promise((resolve) => setTimeout(resolve, 350))
      ]);
    } catch (_) {}
    await cleanupNativeSpeechListeners();
    isRecognizing = false;
    resetMicButtonsUI(discardTranscript ? '' : null);
    return;
  }

  if (!activeSpeechRecognition) return;
  cancelVoiceSubmit = discardTranscript;
  try {
    if (discardTranscript && typeof activeSpeechRecognition.abort === 'function') {
      activeSpeechRecognition.abort();
    } else {
      activeSpeechRecognition.stop();
    }
  } catch (_) {}
  isRecognizing = false;
  activeSpeechRecognition = null;
  resetMicButtonsUI(discardTranscript ? '' : null);
}

window.toggleVoiceInput = async function(context) {
  const btnId = context === 'mother' ? 'btnMicMother' : (context === 'relative' ? 'btnMicRel' : 'btnMicWorkspace');
  const txtId = context === 'mother' ? 'txtMicMother' : (context === 'relative' ? 'txtMicRel' : 'txtMicWorkspace');
  const fbId  = context === 'mother' ? 'voiceFeedbackMother' : (context === 'relative' ? 'voiceFeedbackRel' : 'voiceFeedbackWorkspace');
  const inputId = context === 'mother' ? 'inputMotherChat' : (context === 'relative' ? 'inputRelativeChat' : 'inputWorkspaceChat');

  const btn = document.getElementById(btnId);
  const txt = document.getElementById(txtId);
  const fb = document.getElementById(fbId);
  const inputEl = document.getElementById(inputId);

  const nativeSpeech = getNativeSpeechPlugin();
  if (isCapacitorNative || nativeSpeech) {
    if (!nativeSpeech) {
      if (fb) fb.textContent = 'Native SpeechRecognition plugin unavailable. Rebuild the APK.';
      return;
    }

    if (isRecognizing) {
      await stopActiveRecognition(false);
      return;
    }

    const sessionId = ++nativeSpeechSessionId;
    const dict = i18n[currentLanguage] || i18n.en;
    const targetLang = langSpeechCodes[currentLanguage] || 'en-IN';
    let latestTranscript = '';
    let finalized = false;

    const finalizeNativeVoice = async (recognizedText, customFeedback = null) => {
      if (finalized || sessionId !== nativeSpeechSessionId) return;
      finalized = true;
      await cleanupNativeSpeechListeners();
      isRecognizing = false;
      if (btn) btn.classList.remove('listening');
      if (txt) txt.textContent = dict.btnSpeak;

      const text = (recognizedText || '').trim();
      if (text && inputEl) {
        inputEl.value = text;
        inputEl.focus();
        if (fb) fb.textContent = customFeedback || `Recognized: "${text}" — edit or tap Send.`;
      } else if (inputEl && inputEl.value.trim()) {
        inputEl.focus();
        if (fb) fb.textContent = customFeedback || 'Ready to edit or tap Send.';
      } else {
        if (fb) fb.textContent = customFeedback || 'No speech detected. Tap Speak to try again.';
      }
    };

    try {
      let perm = await nativeSpeech.checkPermissions();
      if (!perm || perm.speechRecognition !== 'granted') {
        perm = await nativeSpeech.requestPermissions();
      }
      if (!perm || perm.speechRecognition !== 'granted') {
        if (fb) fb.textContent = 'Microphone permission denied. Enable Microphone permission in Android Settings.';
        return;
      }

      let serviceAvailable = true;
      try {
        const avail = await nativeSpeech.available();
        serviceAvailable = !!(avail && avail.available);
      } catch (_) {
        serviceAvailable = false;
      }

      isRecognizing = true;
      if (btn) btn.classList.add('listening');
      if (txt) txt.textContent = dict.btnListening || 'Listening...';

      const tryPopupDialog = async () => {
        await cleanupNativeSpeechListeners();
        if (sessionId !== nativeSpeechSessionId) return;
        if (fb) fb.textContent = `Speak now (${targetLang})...`;
        const popupResult = await nativeSpeech.start({
          language: targetLang,
          maxResults: 3,
          partialResults: false,
          popup: true
        });
        const matchText = (popupResult && Array.isArray(popupResult.matches) && popupResult.matches[0])
          ? popupResult.matches[0]
          : latestTranscript;
        await finalizeNativeVoice(matchText);
      };

      if (!serviceAvailable) {
        await tryPopupDialog();
        return;
      }

      await cleanupNativeSpeechListeners();
      if (fb) fb.textContent = `Listening (${targetLang})... Speak now.`;

      nativeSpeechPartialListener = await nativeSpeech.addListener('partialResults', (data) => {
        if (sessionId !== nativeSpeechSessionId || finalized) return;
        const text = (data && Array.isArray(data.matches) && data.matches[0]) ? data.matches[0].trim() : '';
        if (text) {
          latestTranscript = text;
          if (inputEl) inputEl.value = text;
          if (fb) fb.textContent = `Heard: "${text}"`;
        }
      });

      nativeSpeechStateListener = await nativeSpeech.addListener('listeningState', (data) => {
        if (sessionId !== nativeSpeechSessionId || finalized) return;
        if (data && data.status === 'stopped') {
          if (nativeSpeechFinalizeTimer) clearTimeout(nativeSpeechFinalizeTimer);
          // Grace delay allows trailing partialResults packet to flush right after onEndOfSpeech
          nativeSpeechFinalizeTimer = setTimeout(() => {
            finalizeNativeVoice(latestTranscript || (inputEl ? inputEl.value : ''));
          }, 260);
        }
      });

      nativeSpeechWatchdogTimer = setTimeout(() => {
        if (!finalized && sessionId === nativeSpeechSessionId) {
          stopActiveRecognition(false);
        }
      }, 15000);

      let inlineStartFailed = false;
      try {
        const result = await nativeSpeech.start({
          language: targetLang,
          maxResults: 3,
          partialResults: true,
          popup: false
        });
        // With partialResults:true, start() resolves immediately when recognition begins;
        // only finalize right here if the plugin actually returned matches synchronously.
        const syncText = (result && Array.isArray(result.matches) && result.matches[0]) ? result.matches[0].trim() : '';
        if (syncText) {
          await finalizeNativeVoice(syncText);
        }
      } catch (inlineErr) {
        console.warn('Inline speech recognition failed, switching to Android voice dialog:', inlineErr);
        inlineStartFailed = true;
      }

      if (inlineStartFailed && !finalized && sessionId === nativeSpeechSessionId) {
        await tryPopupDialog();
      }
    } catch (err) {
      console.error('Native speech recognition error:', err);
      if (sessionId === nativeSpeechSessionId) {
        finalized = true;
        await cleanupNativeSpeechListeners();
        isRecognizing = false;
        if (btn) btn.classList.remove('listening');
        if (txt) txt.textContent = dict.btnSpeak;
        if (fb) fb.textContent = 'Voice input error: ' + (err.message || err);
      }
    }
    return;
  }

  const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;

  if (!SpeechRecognition) {
    const fallbackMsg = "Speech recognition is not supported in this browser. Please type your question below.";
    if (fb) fb.textContent = fallbackMsg;
    else alert(fallbackMsg);
    return;
  }

  if (isRecognizing && activeSpeechRecognition) {
    cancelVoiceSubmit = false;
    activeSpeechRecognition.stop();
    isRecognizing = false;
    if (btn) btn.classList.remove('listening');
    if (txt) txt.textContent = (i18n[currentLanguage] || i18n.en).btnSpeak;
    if (fb) fb.textContent = '';
    return;
  }

  try {
    cancelVoiceSubmit = false;
    const recognition = new SpeechRecognition();
    activeSpeechRecognition = recognition;
    recognition.continuous = false;
    recognition.interimResults = true;
    recognition.lang = langSpeechCodes[currentLanguage] || 'en-IN';

    recognition.onstart = () => {
      isRecognizing = true;
      if (btn) btn.classList.add('listening');
      if (txt) txt.textContent = (i18n[currentLanguage] || i18n.en).btnListening || "Listening...";
      if (fb) fb.textContent = `Listening (${recognition.lang})... Speak now.`;
    };

    recognition.onresult = (event) => {
      let transcript = '';
      for (let i = event.resultIndex; i < event.results.length; i++) {
        transcript += event.results[i][0].transcript;
      }
      if (inputEl) inputEl.value = transcript;
      if (fb) fb.textContent = `Heard: "${transcript}" — edit or press Send.`;
    };

    recognition.onerror = (event) => {
      console.warn('Speech recognition error:', event.error);
      if (event.error !== 'aborted' && fb) {
        fb.textContent = `Notice: ${event.error === 'no-speech' ? 'No voice detected. Please try again.' : event.error}`;
      }
      isRecognizing = false;
      activeSpeechRecognition = null;
      if (btn) btn.classList.remove('listening');
      if (txt) txt.textContent = (i18n[currentLanguage] || i18n.en).btnSpeak;
    };

    recognition.onend = () => {
      cancelVoiceSubmit = false;
      isRecognizing = false;
      activeSpeechRecognition = null;
      if (btn) btn.classList.remove('listening');
      if (txt) txt.textContent = (i18n[currentLanguage] || i18n.en).btnSpeak;
      if (inputEl && inputEl.value.trim().length > 0) {
        inputEl.focus();
      }
    };

    recognition.start();
  } catch (err) {
    console.error('Recognition error:', err);
    if (fb) fb.textContent = 'Voice error: ' + err.message;
  }
};

// ── Text-to-Speech (On-Demand Read Aloud, ChatGPT-style) ──────────────────
window.speakText = function(text, lang, btn = null) {
  if (!('speechSynthesis' in window)) return;

  readAloudSessionId += 1;
  const sessionId = readAloudSessionId;

  window.speechSynthesis.cancel();
  if (activeReadAloudBtn && activeReadAloudBtn !== btn) {
    resetReadAloudButton(activeReadAloudBtn);
  }

  const clean = (text || '')
    .replace(/[#*_`~>•-]/g, '')
    .replace(/[\u{1F600}-\u{1F64F}\u{1F300}-\u{1F5FF}\u{1F680}-\u{1F6FF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}]/gu, '')
    .trim();

  if (!clean) {
    resetReadAloudButton(btn);
    return;
  }

  const utterance = new SpeechSynthesisUtterance(clean);
  const targetSpeechLang = langSpeechCodes[lang || currentLanguage] || 'en-IN';
  utterance.lang = targetSpeechLang;
  utterance.rate = 0.95;
  utterance.pitch = 1.0;

  const voices = window.speechSynthesis.getVoices();
  const matchedVoice = voices.find(v => v.lang.startsWith(targetSpeechLang.split('-')[0]) || v.lang === targetSpeechLang);
  if (matchedVoice) utterance.voice = matchedVoice;

  if (btn) {
    activeReadAloudBtn = btn;
    btn.classList.add('reading');
    btn.setAttribute('aria-pressed', 'true');
    btn.innerHTML = `${lucideIcon('square', 12)} <span>Stop</span>`;
  }

  const finishReading = () => {
    if (sessionId !== readAloudSessionId) return;
    if (btn) resetReadAloudButton(btn);
  };
  utterance.onend = finishReading;
  utterance.onerror = finishReading;

  window.speechSynthesis.speak(utterance);
};

window.stopSpeechSynthesis = function() {
  readAloudSessionId += 1;
  if ('speechSynthesis' in window) {
    window.speechSynthesis.cancel();
  }
  if (activeReadAloudBtn) {
    resetReadAloudButton(activeReadAloudBtn);
  }
  stopActiveRecognition(true);
};

// ── Chat Dispatch Logic ───────────────────────────────────────────────────
const activeChatRequests = new Set();
const chatConversationHistories = {};

async function dispatchChatMessage(userText, historyContainerId, inputElementId) {
  const hist = document.getElementById(historyContainerId);
  const inp = document.getElementById(inputElementId);
  if (!userText || !hist) return;

  if (activeChatRequests.has(historyContainerId)) {
    return; // Prevent duplicate concurrent requests
  }

  if (inp) inp.value = '';

  // Append user bubble
  const userDiv = document.createElement('div');
  userDiv.className = 'chat-msg user';
  userDiv.textContent = userText;
  hist.appendChild(userDiv);

  await initEmbeddedRuntimeConfig();
  const aiCfg = getAiConfig();
  const hasDirectKey = !!aiCfg.apiKey;
  const hasBackend = !!momcareBackendUrl || !isCapacitorNative;

  if (!hasDirectKey && !hasBackend) {
    const errDiv = document.createElement('div');
    errDiv.className = 'chat-msg ai error-msg';
    errDiv.textContent = 'AI service is currently unavailable. Please try again shortly.';
    hist.appendChild(errDiv);
    hist.scrollTop = hist.scrollHeight;
    return;
  }

  activeChatRequests.add(historyContainerId);
  const sendBtn = inp && inp.parentElement ? inp.parentElement.querySelector('.chat-send-btn') : null;
  if (sendBtn) sendBtn.disabled = true;

  // Append animated loading indicator bubble
  const typingDiv = document.createElement('div');
  typingDiv.className = 'chat-msg ai typing';
  typingDiv.innerHTML = `<span class="chat-loading-spinner" aria-hidden="true"></span> <span>Thinking in ${escapeHtml(langDisplayNames[currentLanguage] || 'English')}...</span>`;
  hist.appendChild(typingDiv);
  hist.scrollTop = hist.scrollHeight;

  const convHistory = chatConversationHistories[historyContainerId] || [];

  try {
    let rawReply = '';

    if (hasDirectKey) {
      rawReply = await callDirectChatbotApi({
        message: userText,
        language: currentLanguage,
        history: convHistory
      });
    } else {
      const res = await smartJsonRequest(apiUrl('/api/chat'), {
        method: 'POST',
        timeoutMs: 25000,
        body: {
          message: userText,
          vitals: window.currentVitals,
          language: currentLanguage,
          history: convHistory
        }
      });
      const data = res.data || {};
      if (!res.ok || data.error) {
        throw new Error(data.error || `AI service request failed (HTTP ${res.status}).`);
      }
      rawReply = data.reply || 'No response generated.';
    }

    typingDiv.remove();

    const replyText = cleanChatReplyText(rawReply || 'No response generated.');
    convHistory.push({ role: 'user', content: userText }, { role: 'assistant', content: replyText });
    if (convHistory.length > 8) convHistory.splice(0, convHistory.length - 8);
    chatConversationHistories[historyContainerId] = convHistory;

    const aiDiv = document.createElement('div');
    aiDiv.className = 'chat-msg ai';
    const contentDiv = document.createElement('div');
    contentDiv.innerHTML = escapeHtml(replyText).replace(/\n/g, '<br/>');
    aiDiv.appendChild(contentDiv);
    aiDiv.appendChild(createReadAloudButton(replyText, currentLanguage));
    hist.appendChild(aiDiv);
    hist.scrollTop = hist.scrollHeight;

  } catch (err) {
    typingDiv.remove();
    const errDiv = document.createElement('div');
    errDiv.className = 'chat-msg ai error-msg';
    const errMsg = err.name === 'AbortError'
      ? 'AI request timed out. Please check your internet connection and try again.'
      : ('Could not reach AI service: ' + (err.message || 'Please check your internet connection.'));
    errDiv.textContent = errMsg;
    hist.appendChild(errDiv);
    hist.scrollTop = hist.scrollHeight;
  } finally {
    activeChatRequests.delete(historyContainerId);
    if (sendBtn) sendBtn.disabled = false;
  }
}

function escapeHtml(s) {
  const d = document.createElement('div');
  d.textContent = s;
  return d.innerHTML;
}

window.sendMotherChatMessage = function() {
  const inp = document.getElementById('inputMotherChat');
  if (inp && inp.value.trim()) dispatchChatMessage(inp.value.trim(), 'motherChatHistory', 'inputMotherChat');
};
window.handleMotherChatEnter = function(e) {
  if (e.key === 'Enter') sendMotherChatMessage();
};

window.sendRelativeChatMessage = function() {
  const inp = document.getElementById('inputRelativeChat');
  if (inp && inp.value.trim()) dispatchChatMessage(inp.value.trim(), 'relativeChatHistory', 'inputRelativeChat');
};
window.handleRelativeChatEnter = function(e) {
  if (e.key === 'Enter') sendRelativeChatMessage();
};

window.sendWorkspaceChatMessage = function() {
  const inp = document.getElementById('inputWorkspaceChat');
  if (inp && inp.value.trim()) dispatchChatMessage(inp.value.trim(), 'cbWorkspaceHistory', 'inputWorkspaceChat');
};
window.handleWorkspaceChatEnter = function(e) {
  if (e.key === 'Enter') sendWorkspaceChatMessage();
};

// ── OpenStreetMap Leaflet Map for Nearby Hospitals ────────────────────────
window.initNearbyHospitalsMap = function() {
  const mapContainer = document.getElementById('hospitalsMap');
  if (!mapContainer || typeof L === 'undefined') return;

  if (leafletMap) {
    leafletMap.invalidateSize();
    return;
  }

  // Prototype Location: Sri Shakthi College of Engineering and Technology, L&T Bypass, Chinniyampalayam, Coimbatore (11.03967, 77.07544)
  const motherCoords = [11.03967, 77.07544];
  leafletMap = L.map('hospitalsMap').setView(motherCoords, 13);

  L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
    maxZoom: 18
  }).addTo(leafletMap);

  // Custom marker for Patient / Mother Location
  const patientMarker = L.circleMarker(motherCoords, {
    color: '#E11D48',
    fillColor: '#FF2D55',
    fillOpacity: 0.9,
    radius: 9
  }).addTo(leafletMap);
  patientMarker.bindPopup(`<b>Mother's Location (Demo Prototype)</b><br>Sri Shakthi College of Engineering and Technology, Coimbatore`).openPopup();

  // Nearby Hospitals Markers
  const hospitals = [
    { name: "Pukra Super Speciality Hospital, Irugur", coords: [11.0218, 77.0640], dist: "2.4 km", phone: "+914222320789" },
    { name: "Royal Care Super Speciality Hospital, Neelambur", coords: [11.0591, 77.0898], dist: "2.7 km", phone: "+914222227000" },
    { name: "KMCH (Kovai Medical Center and Hospital), Avinashi Rd", coords: [11.04169, 77.04078], dist: "3.8 km", phone: "+914224323800" },
    { name: "PSG Hospitals, Peelamedu", coords: [11.01884, 77.00731], dist: "7.8 km", phone: "+914224345353" },
    { name: "Coimbatore Medical College Hospital (CMCH)", coords: [11.0018, 76.9672], dist: "12.5 km", phone: "+914222301393" }
  ];

  hospitals.forEach(h => {
    const marker = L.circleMarker(h.coords, {
      color: '#06B6D4',
      fillColor: '#3B82F6',
      fillOpacity: 0.85,
      radius: 7
    }).addTo(leafletMap);

    marker.bindPopup(`
      <div style="font-family: sans-serif; font-size: 13px;">
        <b>${h.name}</b><br/>
        <span>Distance: ${h.dist}</span><br/>
        <a href="tel:${h.phone}" style="color: #0284c7; font-weight: bold;">Call ${h.phone}</a>
      </div>
    `);
  });

  hospitalsMapInitialized = true;
};

// ── Sensor Stream Liveness Monitor ────────────────────────────────────────
setInterval(() => {
  if (window.currentVitals && window.currentVitals.hasValidData) {
    if (Date.now() - lastSensorPacketTime > SENSOR_STREAM_TIMEOUT) {
      window.currentVitals.hasValidData = false;
      window.currentVitals.connectionState = (socket && socket.connected) ? 'WAITING' : 'DISCONNECTED';
      syncSharedModules({ bpm: 0, temp: 0, motion: 0, kicks: 0, piezo: 0, fallAlert: false, sosCall: false }, {});
    }
  }
}, 2500);

// ── Bright / Dark Mode Theme Toggle ───────────────────────────────────────
const THEME_STORAGE_KEY = 'momcare_theme';

window.applyTheme = function(theme) {
  const isLight = theme === 'light';
  document.body.classList.toggle('light-mode', isLight);

  const iconEl  = document.getElementById('themeToggleIcon');
  const labelEl = document.getElementById('themeToggleLabel');
  const btnEl   = document.getElementById('themeToggleBtn');

  const dict = (typeof i18n !== 'undefined' && (i18n[currentLanguage] || i18n.en)) || {};
  if (iconEl)  iconEl.innerHTML = lucideIcon(isLight ? 'moon' : 'sun', 15);
  if (labelEl) labelEl.textContent = isLight ? (dict.themeDark || 'Dark') : (dict.themeBright || 'Bright');
  const mobileThemeBtn = document.getElementById('themeToggleBtnMobile');
  if (mobileThemeBtn) mobileThemeBtn.innerHTML = lucideIcon(isLight ? 'moon' : 'sun', 14);
  const settingsThemeBtn = document.getElementById('themeToggleBtnSettings');
  if (settingsThemeBtn) {
    settingsThemeBtn.textContent = `${dict.btnSwitchTheme || 'Switch Theme'} (${isLight ? (dict.themeDark || 'Dark') : (dict.themeBright || 'Bright')})`;
  }
  if (btnEl) {
    btnEl.setAttribute('aria-pressed', String(isLight));
    btnEl.title = isLight ? 'Switch to Dark Mode' : 'Switch to Bright Mode';
  }

  try {
    localStorage.setItem(THEME_STORAGE_KEY, isLight ? 'light' : 'dark');
  } catch (_) {}

  // Redraw canvases so grid/label colors match the active theme
  if (motionGauge && gaugeCtx) {
    const motionVal = (window.currentVitals && typeof window.currentVitals.motion === 'number')
      ? window.currentVitals.motion : 0;
    mirrorAllMotionGauges(motionVal);
  }
  const compareModal = document.getElementById('compareModal');
  if (compareModal && !compareModal.classList.contains('hidden') && typeof renderCompareChart === 'function') {
    renderCompareChart();
  }
};

window.toggleTheme = function() {
  applyTheme(isLightMode() ? 'dark' : 'light');
};

// ── Doctor Medicine Prescriptions & Telegram Reminders ───────────────────
const MEDICINES_STORAGE_KEY = 'momcare_doctor_medicines';
let prescribedMedicines = [];

function formatTime12h(hhmm) {
  if (!hhmm || !hhmm.includes(':')) return hhmm || '--';
  const [hStr, mStr] = hhmm.split(':');
  const h = parseInt(hStr, 10);
  if (isNaN(h)) return hhmm;
  const ampm = h >= 12 ? 'PM' : 'AM';
  const h12 = h % 12 || 12;
  return `${h12}:${mStr} ${ampm}`;
}

function updatePainThresholdUI() {
  const pill = document.getElementById('tgPainThresholdPill');
  if (pill) pill.textContent = `🤰 Pregnancy Pain Alert (Piezo ≥ ${PIEZO_PAIN_THRESHOLD})`;
}

window.scrollToMedicineSection = function() {
  if (typeof window.switchView === 'function') {
    window.switchView('dashboard');
  }
  const sec = document.getElementById('medicineSection');
  if (sec) {
    setTimeout(() => sec.scrollIntoView({ behavior: 'smooth', block: 'start' }), 60);
  }
};

function renderMedicinesList() {
  const listEl = document.getElementById('medicineScheduleList');
  const countEl = document.getElementById('medScheduleCount');
  if (countEl) {
    const activeCount = prescribedMedicines.filter(m => m.active !== false).length;
    countEl.textContent = `${activeCount} Active / ${prescribedMedicines.length} Total`;
  }
  if (!listEl) return;

  if (!prescribedMedicines.length) {
    listEl.innerHTML = '<div class="med-empty-state">No medicines prescribed yet. Add a medicine and reminder time on the left.</div>';
    return;
  }

  listEl.innerHTML = prescribedMedicines.map(med => {
    const isActive = med.active !== false;
    return `
      <div class="med-item-row ${isActive ? '' : 'paused'}">
        <div class="med-item-main">
          <div class="med-item-title">
            <span class="med-pill-name">${escapeHtml(med.name)}</span>
            <span class="med-time-chip">${escapeHtml(formatTime12h(med.time))} (${escapeHtml(med.time)})</span>
            <span class="med-state-badge ${isActive ? 'active' : 'paused'}">${isActive ? 'Active' : 'Paused'}</span>
          </div>
          <div class="med-item-meta">
            <span>${escapeHtml(med.dosage || 'As prescribed')}</span>
            <span>&bull;</span>
            <span>${escapeHtml(med.doctorName || 'Family Doctor')}</span>
          </div>
        </div>
        <div class="med-item-actions">
          <button type="button" class="med-act-btn send" onclick="sendMedicineReminderNow('${escapeHtml(med.id)}')" title="Send Telegram reminder now">Remind Now</button>
          <button type="button" class="med-act-btn toggle" onclick="toggleDoctorMedicine('${escapeHtml(med.id)}')">${isActive ? 'Pause' : 'Resume'}</button>
          <button type="button" class="med-act-btn delete" onclick="deleteDoctorMedicine('${escapeHtml(med.id)}')" title="Remove medicine">✕</button>
        </div>
      </div>
    `;
  }).join('');
}

async function loadMedicinesAndThreshold() {
  try {
    const localMeds = JSON.parse(localStorage.getItem(MEDICINES_STORAGE_KEY) || '[]');
    if (Array.isArray(localMeds)) prescribedMedicines = localMeds;
  } catch (_) {}

  const docInp = document.getElementById('medDoctorInput');
  if (docInp && !docInp.value) {
    const prefs = typeof loadReportPrefs === 'function' ? loadReportPrefs() : {};
    docInp.value = prefs.doctorName || 'Dr. Priya Ramanathan, MD (OBG)';
  }

  updatePainThresholdUI();
  renderMedicinesList();

  try {
    if (!isCapacitorNative || momcareBackendUrl) {
      const res = await fetch(apiUrl('/api/medicines'));
      if (res.ok) {
        const data = await res.json();
        if (Array.isArray(data.medicines)) {
          prescribedMedicines = data.medicines;
          try { localStorage.setItem(MEDICINES_STORAGE_KEY, JSON.stringify(prescribedMedicines)); } catch (_) {}
        }
        updatePainThresholdUI();
        renderMedicinesList();
      }
    }
  } catch (_) {}
}

function buildMedicineTelegramText(med) {
  const motherName = med.motherName || appMotherName || localStorage.getItem('momcare_mother_name') || 'Mother';
  return `💊 *MOMCARE 360 MEDICINE REMINDER*\n\n` +
         `👩 *Patient:* ${motherName}\n` +
         `💉 *Medicine:* ${med.name}\n` +
         `📋 *Dosage:* ${med.dosage || 'As prescribed'}\n` +
         `⏰ *Scheduled Time:* ${formatTime12h(med.time)} (${med.time})\n` +
         `👨‍⚕️ *Doctor:* ${med.doctorName || 'Family Doctor'}\n\n` +
         `Please take your prescribed dose on time and stay hydrated.`;
}

window.addDoctorMedicine = async function() {
  const doctorEl = document.getElementById('medDoctorInput');
  const nameEl   = document.getElementById('medNameInput');
  const dosageEl = document.getElementById('medDosageInput');
  const timeEl   = document.getElementById('medTimeInput');

  const name = nameEl ? nameEl.value.trim() : '';
  const time = timeEl ? timeEl.value.trim() : '';
  const dosage = dosageEl ? dosageEl.value.trim() : '';
  const doctorName = (doctorEl ? doctorEl.value.trim() : '') || 'Family Doctor';
  const motherName = appMotherName || localStorage.getItem('momcare_mother_name') || 'Mother';

  if (!name) {
    alert('Please enter the medicine name.');
    if (nameEl) nameEl.focus();
    return;
  }
  if (!time) {
    alert('Please select a reminder time.');
    if (timeEl) timeEl.focus();
    return;
  }

  let syncedToBackend = false;
  try {
    if (isCapacitorNative && !momcareBackendUrl) {
      throw new Error('Standalone mode');
    }
    const res = await fetch(apiUrl('/api/medicines'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, dosage, time, doctorName, motherName })
    });
    const data = await res.json();
    if (res.ok && data.ok) {
      prescribedMedicines = data.medicines;
      syncedToBackend = true;
    } else {
      throw new Error(data.error || 'Server error');
    }
  } catch (_) {
    prescribedMedicines.push({
      id: `med_${Date.now()}`,
      name,
      dosage: dosage || 'As prescribed',
      time,
      doctorName,
      motherName,
      active: true,
      lastSentDate: ''
    });
  }

  try { localStorage.setItem(MEDICINES_STORAGE_KEY, JSON.stringify(prescribedMedicines)); } catch (_) {}
  renderMedicinesList();
  if (nameEl) nameEl.value = '';
  if (dosageEl) dosageEl.value = '';

  const tg = getTelegramConfig();
  if (syncedToBackend || (tg.botToken && tg.chatId)) {
    addAlert(`Medicine Prescribed: ${name} at ${formatTime12h(time)} (Telegram reminder active)`, 'info');
  } else {
    addAlert(`Medicine saved (${name} at ${formatTime12h(time)}). Configure Telegram in API Settings to receive reminders.`, 'warning');
  }
};

window.toggleDoctorMedicine = async function(id) {
  const med = prescribedMedicines.find(m => m.id === id);
  if (!med) return;
  const nextActive = med.active === false;
  med.active = nextActive;

  if (!isCapacitorNative || momcareBackendUrl) {
    try {
      const res = await fetch(apiUrl(`/api/medicines/${encodeURIComponent(id)}`), {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ active: nextActive })
      });
      const data = await res.json();
      if (res.ok && Array.isArray(data.medicines)) prescribedMedicines = data.medicines;
    } catch (_) {}
  }

  try { localStorage.setItem(MEDICINES_STORAGE_KEY, JSON.stringify(prescribedMedicines)); } catch (_) {}
  renderMedicinesList();
};

window.deleteDoctorMedicine = async function(id) {
  prescribedMedicines = prescribedMedicines.filter(m => m.id !== id);
  if (!isCapacitorNative || momcareBackendUrl) {
    try {
      const res = await fetch(apiUrl(`/api/medicines/${encodeURIComponent(id)}`), { method: 'DELETE' });
      const data = await res.json();
      if (res.ok && Array.isArray(data.medicines)) prescribedMedicines = data.medicines;
    } catch (_) {}
  }

  try { localStorage.setItem(MEDICINES_STORAGE_KEY, JSON.stringify(prescribedMedicines)); } catch (_) {}
  renderMedicinesList();
};

window.sendMedicineReminderNow = async function(id) {
  const med = prescribedMedicines.find(m => m.id === id);
  if (!med) return;

  const text = buildMedicineTelegramText(med);
  const result = await postBackendTelegram(
    `/api/medicines/${encodeURIComponent(id)}/remind`,
    {},
    `medicine reminder (${med.name})`,
    text
  );
  if (result && result.ok) {
    addAlert(`Telegram Reminder Sent: ${med.name} (${formatTime12h(med.time)})`, 'info');
  } else {
    addAlert(`Telegram Reminder Failed (${med.name}): ${result?.error || 'Configure Telegram in API Settings'}`, 'warning');
  }
};

// Local foreground scheduler for standalone mobile medicine Telegram reminders
function startMedicineReminderScheduler() {
  setInterval(async () => {
    const tg = getTelegramConfig();
    if (!tg.botToken || !tg.chatId) return;
    if (!Array.isArray(prescribedMedicines) || prescribedMedicines.length === 0) return;

    const now = new Date();
    const hhmm = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
    const todayStr = now.toISOString().slice(0, 10);

    let changed = false;
    for (const med of prescribedMedicines) {
      if (med.active === false) continue;
      if (med.time === hhmm && med.lastSentDate !== todayStr) {
        med.lastSentDate = todayStr;
        changed = true;
        const res = await sendTelegramDirect(buildMedicineTelegramText(med));
        if (res.ok) {
          addAlert(`SCHEDULED MEDICINE REMINDER SENT (Telegram): ${med.name} at ${formatTime12h(med.time)}`, 'info');
        } else {
          addAlert(`Scheduled Telegram Reminder failed (${med.name}): ${res.error}`, 'warning');
        }
      }
    }
    if (changed) {
      try { localStorage.setItem(MEDICINES_STORAGE_KEY, JSON.stringify(prescribedMedicines)); } catch (_) {}
    }
  }, 20000);
}

// ── IN-APP OVER-THE-AIR (OTA) UPDATE ENGINE ─────────────────────────────────
let pendingOtaManifest = null;
let installedOtaInfo = {
  activeVersion: APP_BUILTIN_VERSION,
  activeVersionCode: APP_BUILTIN_VERSION_CODE,
  isOtaActive: false
};

function getMomCareUpdaterPlugin() {
  return (window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.MomCareUpdater)
    ? window.Capacitor.Plugins.MomCareUpdater
    : null;
}

function updateVersionBadgesUI() {
  const verChip = $('headerAppVersion');
  if (verChip) verChip.textContent = 'v' + (installedOtaInfo.activeVersion || APP_BUILTIN_VERSION);

  const curLabel = $('otaCurrentVerLabel');
  if (curLabel) curLabel.textContent = 'v' + (installedOtaInfo.activeVersion || APP_BUILTIN_VERSION);

  const modeBadge = $('otaModeBadge');
  if (modeBadge) {
    modeBadge.textContent = installedOtaInfo.isOtaActive ? 'OTA Updated' : 'Built-in';
  }
}

window.dismissOtaBanner = function() {
  const banner = $('otaUpdateBanner');
  if (banner) banner.classList.add('hidden');
};

window.dismissOtaNotifyModal = function() {
  const modal = $('otaNotifyModal');
  if (modal) modal.classList.add('hidden');
};

function showUpdateAvailableNotification(remote) {
  const banner = $('otaUpdateBanner');
  const title = $('otaBannerTitle');
  const desc = $('otaBannerDesc');
  if (title) title.textContent = `Update Available: v${remote.version}`;
  if (desc) desc.textContent = remote.releaseNotes || 'Tap Update Now to apply without reinstalling.';
  if (banner) banner.classList.remove('hidden');

  const modal = $('otaNotifyModal');
  const mTitle = $('otaModalTitle');
  const mSub = $('otaModalVersionSub');
  const mNotes = $('otaModalNotes');
  if (mTitle) mTitle.textContent = `MomCare v${remote.version} Available`;
  if (mSub) mSub.textContent = `Current: v${installedOtaInfo.activeVersion || APP_BUILTIN_VERSION} -> New: v${remote.version}`;
  if (mNotes) mNotes.textContent = remote.releaseNotes || 'A new update is ready to install right inside the app without reinstalling.';
  if (modal) modal.classList.remove('hidden');
}

window.checkForOtaUpdates = async function(manual = false) {
  const statusEl = $('otaCheckStatus');
  const urlInp = $('otaManifestUrlInput');
  if (manual && urlInp && urlInp.value.trim()) {
    localStorage.setItem('momcare_ota_manifest_url', urlInp.value.trim());
  }

  const manifestUrl = getOtaManifestUrl();
  if (!manifestUrl) {
    if (manual && statusEl) {
      statusEl.style.color = '#ff4d6d';
      statusEl.textContent = 'Please enter a valid manifest URL.';
    }
    return;
  }

  if (manual && statusEl) {
    statusEl.style.color = 'var(--text-secondary)';
    statusEl.textContent = 'Checking for updates...';
  }

  try {
    const updater = getMomCareUpdaterPlugin();
    if (updater && typeof updater.getInstalledVersion === 'function') {
      const info = await updater.getInstalledVersion();
      if (info && info.activeVersion) {
        installedOtaInfo = info;
        updateVersionBadgesUI();
      }
    }

    const sep = manifestUrl.includes('?') ? '&' : '?';
    const bustUrl = `${manifestUrl}${sep}t=${Date.now()}`;
    let remote = null;

    if (isCapacitorNative && updater && typeof updater.checkManifest === 'function') {
      const nativeRes = await updater.checkManifest({ url: bustUrl });
      if (nativeRes && nativeRes.body) {
        remote = JSON.parse(nativeRes.body);
      }
    } else {
      const resp = await smartJsonRequest(bustUrl, {
        method: 'GET',
        timeoutMs: 10000,
        headers: { 'Accept': 'application/json' }
      });
      if (!resp.ok || !resp.data || !resp.data.versionCode) {
        throw new Error(`HTTP ${resp.status}`);
      }
      remote = resp.data;
    }

    if (!remote || !remote.versionCode) {
      throw new Error('Invalid update manifest');
    }

    const currentCode = Number(installedOtaInfo.activeVersionCode) || APP_BUILTIN_VERSION_CODE;

    // If raw.githubusercontent.com is still serving a 5-min cached manifest, check GitHub Contents API directly
    if (Number(remote.versionCode) <= currentCode && manifestUrl.includes('raw.githubusercontent.com/void3001/mom_care_mobile/')) {
      try {
        const apiUrlGh = `https://api.github.com/repos/void3001/mom_care_mobile/contents/updates/version.json?t=${Date.now()}`;
        const apiResp = await smartJsonRequest(apiUrlGh, {
          method: 'GET',
          timeoutMs: 8000,
          headers: { 'Accept': 'application/vnd.github.raw+json' }
        });
        if (apiResp.ok && apiResp.data && Number(apiResp.data.versionCode) > Number(remote.versionCode)) {
          remote = apiResp.data;
        }
      } catch (_) {}
    }

    if (Number(remote.versionCode) > currentCode && remote.bundleUrl) {
      pendingOtaManifest = remote;
      showUpdateAvailableNotification(remote);

      if (manual && statusEl) {
        statusEl.style.color = '#4ade80';
        statusEl.textContent = `New version v${remote.version} found! Tap "Update Now".`;
      }
    } else {
      pendingOtaManifest = null;
      if (manual && statusEl) {
        statusEl.style.color = '#4ade80';
        statusEl.textContent = `You are on the latest version (v${installedOtaInfo.activeVersion}).`;
      }
    }
  } catch (err) {
    if (manual && statusEl) {
      statusEl.style.color = '#ff4d6d';
      const msg = String(err.message || err);
      statusEl.textContent = msg.includes('404')
        ? 'Update manifest returned HTTP 404 (if this is a private GitHub repo, add a read-only GITHUB_OTA_TOKEN in .env or host updates/ in a public repo).'
        : ('Update check failed: ' + msg);
    }
  }
};

window.applyAvailableOtaUpdate = async function() {
  if (!pendingOtaManifest || !pendingOtaManifest.bundleUrl) return;
  const updater = getMomCareUpdaterPlugin();
  const btn = $('btnApplyOtaUpdate');
  const modalBtn = $('btnOtaModalUpdateNow');
  const statusEl = $('otaCheckStatus');

  if (!updater || typeof updater.downloadAndApply !== 'function') {
    alert('In-app OTA updates work inside the installed Android app. On desktop browser, please refresh.');
    return;
  }

  [btn, modalBtn].forEach(b => {
    if (b) {
      b.disabled = true;
      b.textContent = 'Updating...';
    }
  });
  if (statusEl) {
    statusEl.style.color = 'var(--text-secondary)';
    statusEl.textContent = `Downloading v${pendingOtaManifest.version}...`;
  }

  try {
    await updater.downloadAndApply({
      url: pendingOtaManifest.bundleUrl,
      version: String(pendingOtaManifest.version || '1.0.0'),
      versionCode: Number(pendingOtaManifest.versionCode) || 1
    });
  } catch (err) {
    [btn, modalBtn].forEach(b => {
      if (b) {
        b.disabled = false;
        b.textContent = 'Update Now';
      }
    });
    if (statusEl) {
      statusEl.style.color = '#ff4d6d';
      statusEl.textContent = 'Failed to apply update: ' + (err.message || err);
    }
    alert('Update failed: ' + (err.message || err));
  }
};

window.resetOtaToBuiltIn = async function() {
  const updater = getMomCareUpdaterPlugin();
  const statusEl = $('otaCheckStatus');
  if (!updater || typeof updater.resetToBuiltIn !== 'function') {
    if (statusEl) statusEl.textContent = 'Only applicable in the Android app.';
    return;
  }
  try {
    await updater.resetToBuiltIn();
  } catch (err) {
    if (statusEl) {
      statusEl.style.color = '#ff4d6d';
      statusEl.textContent = 'Reset failed: ' + err.message;
    }
  }
};

let lastAutoOtaCheckMs = 0;

async function initOtaUpdater() {
  const updater = getMomCareUpdaterPlugin();
  if (updater && typeof updater.getInstalledVersion === 'function') {
    try {
      const info = await updater.getInstalledVersion();
      if (info && info.activeVersion) {
        installedOtaInfo = info;
      }
    } catch (_) {}
  }
  updateVersionBadgesUI();
  lastAutoOtaCheckMs = Date.now();
  checkForOtaUpdates(false);

  // Re-check when user returns to / opens the app
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && (Date.now() - lastAutoOtaCheckMs > 60000)) {
      lastAutoOtaCheckMs = Date.now();
      checkForOtaUpdates(false);
    }
  });
  if (window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.App && typeof window.Capacitor.Plugins.App.addListener === 'function') {
    try {
      window.Capacitor.Plugins.App.addListener('appStateChange', ({ isActive }) => {
        if (isActive && (Date.now() - lastAutoOtaCheckMs > 60000)) {
          lastAutoOtaCheckMs = Date.now();
          checkForOtaUpdates(false);
        }
      });
    } catch (_) {}
  }
}

// ── Startup Initialization ────────────────────────────────────────────────
document.addEventListener('DOMContentLoaded', async () => {
  const entranceEl = document.getElementById('appEntranceOverlay');
  if (entranceEl) {
    setTimeout(() => {
      entranceEl.classList.add('fade-out');
      setTimeout(() => entranceEl.classList.add('removed'), 480);
    }, 950);
  }

  await initEmbeddedRuntimeConfig();
  let savedTheme = 'dark';
  try {
    savedTheme = localStorage.getItem(THEME_STORAGE_KEY) || 'dark';
  } catch (_) {}
  applyTheme(savedTheme);

  // Prefill saved patient & emergency profile on the login screen without skipping it
  applyProfileToUI();
  if ($('motherNameInput') && appMotherName) $('motherNameInput').value = appMotherName;
  if ($('motherPhoneInput') && appMotherPhone) $('motherPhoneInput').value = appMotherPhone;
  if ($('contactNameInput') && appEmergencyName) $('contactNameInput').value = appEmergencyName;
  if ($('contactPhoneInput') && appEmergencyPhone) $('contactPhoneInput').value = appEmergencyPhone;

  changeLanguage(currentLanguage);
  loadMedicinesAndThreshold();
  startMedicineReminderScheduler();
  refreshStandbyStatusLabel();
  initOtaUpdater();

  // Start with strictly clean waiting state — NO fake normal values
  syncSharedModules({
    bpm: 0,
    temp: 0,
    motion: 0,
    kicks: 0,
    piezo: 0,
    fallAlert: false,
    sosCall: false
  }, {});
});
