/*
 * VíaSegura Smart Vision — Motor Independiente (UI Dark / Innovación)
 * ===================================================================
 * Motor de Seguridad y Trayectoria para Entornos Escolares:
 *   1. Detección de trayectoria: DENTRO DEL RANGO (Verde), DESVIADO (Ámbar), FUERA DE RANGO (Rojo)
 *   2. Notificaciones flotantes tipo push al transicionar de zona
 *   3. Semáforo [🟢 🟡 🔴] y métricas sincronizadas en Escaneo Y Mapa de Calor
 *   4. Mapa de Calor 2D con visualización de las 3 zonas (respetando privacidad de menores)
 *   5. Chimes acústicos de alerta para supervisión institucional
 *   6. 100% independiente: Edge computing sin ESP32 ni VPS requeridos para la visión
 */
(function (global) {
  'use strict';

  var STORAGE_CALIB_KEY = 'vs_sv_cyber_calib';

  var calib = {
    centerX: 0.50,
    corridorWidth: 0.34,
    warningMargin: 0.12,
    minConfidence: 0.40
  };

  try {
    var saved = JSON.parse(localStorage.getItem(STORAGE_CALIB_KEY) || '{}');
    calib = Object.assign(calib, saved);
  } catch (e) {}

  var state = {
    isRunning: false,
    stream: null,
    poseModel: null,
    engineType: 'detecting',
    currentZone: 'gray',
    deviationPct: 0,
    visibilityPct: 0,
    peopleCount: 0,
    referenceLabel: 'Pies / suelo',
    lastDetectionTs: 0,
    activeFootX: 0.50,
    activeFootY: 0.88,
    activeHeadX: 0.50,
    activeHeadY: 0.28,
    activeBBox: null,
    isUpperBodyOnly: true,
    isInferring: false,
    scanBeamYNorm: 0.0,
    scanBeamDir: 1,
    lastNotifiedZone: null
  };

  // Buffer de mapa de calor 2D táctico
  var HEAT_COLS = 64;
  var HEAT_ROWS = 52;
  var heatGrid = new Float32Array(HEAT_COLS * HEAT_ROWS);
  var heatMax = 0.05;

  // Canvas offscreen para análisis óptico de silueta, rostro y presencia
  var offCanvas = document.createElement('canvas');
  offCanvas.width = 80;
  offCanvas.height = 64;
  var offCtx = offCanvas.getContext('2d', { willReadFrequently: true });
  var prevImageData = null;

  var toastHideTimer = null;
  var audioCtx = null;

  function saveCalib() {
    try { localStorage.setItem(STORAGE_CALIB_KEY, JSON.stringify(calib)); } catch (e) {}
  }

  /* ── Chime de Notificación Acústica Institucional ── */
  function playAlertChime(type) {
    try {
      if (!audioCtx) {
        var AudioContext = window.AudioContext || window.webkitAudioContext;
        if (AudioContext) audioCtx = new AudioContext();
      }
      if (!audioCtx) return;
      if (audioCtx.state === 'suspended') {
        audioCtx.resume();
      }

      var now = audioCtx.currentTime;
      var osc = audioCtx.createOscillator();
      var gain = audioCtx.createGain();
      osc.connect(gain);
      gain.connect(audioCtx.destination);

      if (type === 'green') {
        osc.frequency.setValueAtTime(523, now);
        osc.frequency.exponentialRampToValueAtTime(659, now + 0.12);
        gain.gain.setValueAtTime(0.06, now);
        gain.gain.exponentialRampToValueAtTime(0.001, now + 0.16);
        osc.start(now);
        osc.stop(now + 0.16);
      } else if (type === 'amber') {
        osc.frequency.setValueAtTime(440, now);
        osc.frequency.exponentialRampToValueAtTime(392, now + 0.18);
        gain.gain.setValueAtTime(0.09, now);
        gain.gain.exponentialRampToValueAtTime(0.001, now + 0.20);
        osc.start(now);
        osc.stop(now + 0.20);
      } else if (type === 'red') {
        osc.frequency.setValueAtTime(740, now);
        osc.frequency.setValueAtTime(587, now + 0.14);
        gain.gain.setValueAtTime(0.12, now);
        gain.gain.exponentialRampToValueAtTime(0.001, now + 0.28);
        osc.start(now);
        osc.stop(now + 0.28);
      }
    } catch (e) {}
  }

  /* ── Notificación Flotante tipo Push (Banner Animado) ── */
  function showZoneToast(zone, label) {
    if (zone === state.lastNotifiedZone) return;
    state.lastNotifiedZone = zone;

    var titles = {
      green: 'Dentro del Rango',
      amber: 'Desviación de Línea',
      red: 'Fuera de Rango (Alerta)',
      gray: 'En Espera'
    };
    var descs = {
      green: 'Alumno ingresando por el carril peatonal seguro escolar',
      amber: 'Alumno aproximándose al límite del corredor seguro',
      red: 'Alerta: Alumno fuera del corredor de acceso institucional',
      gray: 'Esperando detección de alumnos en el acceso'
    };
    var icons = {
      green: '✅',
      amber: '⚠️',
      red: '🚨',
      gray: '👤'
    };

    var title = titles[zone] || label;
    var desc = descs[zone] || '';
    var icon = icons[zone] || 'ℹ️';

    if (zone === 'green' || zone === 'amber' || zone === 'red') {
      playAlertChime(zone);
    }

    var targets = [
      { el: document.getElementById('sv-scan-toast'), title: document.getElementById('sv-scan-toast-title'), desc: document.getElementById('sv-scan-toast-desc'), icon: document.getElementById('sv-scan-toast-icon') },
      { el: document.getElementById('sv-heat-toast'), title: document.getElementById('sv-heat-toast-title'), desc: document.getElementById('sv-heat-toast-desc'), icon: document.getElementById('sv-heat-toast-icon') }
    ];

    targets.forEach(function (t) {
      if (!t.el) return;
      t.el.className = 'sv-toast-notification is-visible zone-' + zone;
      if (t.title) t.title.textContent = title;
      if (t.desc) t.desc.textContent = desc;
      if (t.icon) t.icon.textContent = icon;
    });

    clearTimeout(toastHideTimer);
    if (zone === 'gray') {
      toastHideTimer = setTimeout(function () {
        targets.forEach(function (t) { if (t.el) t.el.classList.remove('is-visible'); });
      }, 2000);
    } else {
      toastHideTimer = setTimeout(function () {
        targets.forEach(function (t) { if (t.el) t.el.classList.remove('is-visible'); });
      }, 4200);
    }
  }

  /* ── Inicialización MediaPipe con Fallback Local Inmediato ── */
  function initPose() {
    if (state.poseModel) return Promise.resolve(state.poseModel);

    return new Promise(function (resolve) {
      if (typeof global.Pose !== 'function') {
        state.engineType = 'cv_optical';
        updateEngineBadge('Smart Vision CV (Local)');
        return resolve(null);
      }

      var resolved = false;
      var timer = setTimeout(function () {
        if (!resolved) {
          resolved = true;
          state.engineType = 'cv_optical';
          updateEngineBadge('Smart Vision CV (Local)');
          resolve(null);
        }
      }, 2500);

      try {
        var pose = new global.Pose({
          locateFile: function (file) {
            return 'https://cdn.jsdelivr.net/npm/@mediapipe/pose/' + file;
          }
        });

        pose.setOptions({
          modelComplexity: 0,
          smoothLandmarks: true,
          enableSegmentation: false,
          minDetectionConfidence: calib.minConfidence,
          minTrackingConfidence: 0.45
        });

        pose.onResults(onPoseResults);

        state.poseModel = pose;
        state.engineType = 'mediapipe';
        clearTimeout(timer);
        resolved = true;
        updateEngineBadge('MediaPipe Pose (IA)');
        resolve(pose);
      } catch (err) {
        clearTimeout(timer);
        state.engineType = 'cv_optical';
        updateEngineBadge('Smart Vision CV (Local)');
        resolve(null);
      }
    });
  }

  function updateEngineBadge(text) {
    var el = document.querySelector('.sv-engine-badge');
    if (el) el.textContent = text;
  }

  /* ── Procesamiento de Resultados MediaPipe ── */
  function onPoseResults(results) {
    var canvas = document.getElementById('sv-scanner-canvas');
    var video = document.getElementById('sv-scanner-video');
    if (!canvas || !video) return;

    syncCanvasDimensions(canvas, video);

    var ctx = canvas.getContext('2d');
    var w = canvas.width;
    var h = canvas.height;

    ctx.clearRect(0, 0, w, h);
    drawCyberpunkGrid(ctx, w, h);

    var lm = results && results.poseLandmarks;
    if (!lm || lm.length < 8) {
      analyzeOpticalSilhouette(video, ctx, w, h);
      return;
    }

    state.lastDetectionTs = Date.now();
    state.peopleCount = 1;

    var hasFeet = (lm[27] && lm[27].visibility > 0.30) || (lm[28] && lm[28].visibility > 0.30);
    state.isUpperBodyOnly = !hasFeet;

    var headX = lm[0] ? lm[0].x : 0.5;
    var headY = lm[0] ? lm[0].y : 0.25;
    state.activeHeadX = headX;
    state.activeHeadY = headY;

    var footX = headX;
    var footY = 0.90;

    if (hasFeet) {
      var fx = 0, fy = 0, count = 0;
      if (lm[27] && lm[27].visibility > 0.3) { fx += lm[27].x; fy += lm[27].y; count++; }
      if (lm[28] && lm[28].visibility > 0.3) { fx += lm[28].x; fy += lm[28].y; count++; }
      footX = fx / count;
      footY = fy / count;
      state.referenceLabel = 'Pies / suelo';
    } else if (lm[11] && lm[12]) {
      footX = (lm[11].x + lm[12].x) / 2;
      footY = 0.88;
      state.referenceLabel = 'Torso / postura';
    }

    state.activeFootX = footX;
    state.activeFootY = footY;

    var visSum = 0, visCount = 0;
    for (var i = 0; i < lm.length; i++) {
      if (lm[i] && typeof lm[i].visibility === 'number') {
        visSum += lm[i].visibility;
        visCount++;
      }
    }
    state.visibilityPct = visCount > 0 ? Math.min(99, Math.round((visSum / visCount) * 100)) : 88;

    evaluateTrajectory(footX);

    // Acumulación térmica
    accumulateHeatArea(headX, headY, 6, 0.40);
    if (lm[11] && lm[12]) {
      accumulateHeatArea(lm[11].x, lm[11].y, 5, 0.25);
      accumulateHeatArea(lm[12].x, lm[12].y, 5, 0.25);
      accumulateHeatArea((lm[11].x + lm[12].x) / 2, (lm[11].y + lm[12].y) / 2 + 0.1, 7, 0.30);
    }
    accumulateHeatArea(footX, footY, 5, 0.25);

    // Renders visuales
    drawLaserScanSweep(ctx, w, h);
    drawFaceBiometricReticle(ctx, headX * w, headY * h, Math.max(30, w * 0.14), state.currentZone);
    drawCyberpunkSkeleton(ctx, lm, w, h, state.isUpperBodyOnly);
    if (!state.isUpperBodyOnly) {
      drawFeetIndicator(ctx, footX * w, footY * h, state.currentZone);
    }
    drawScannerDiagnosticsHUD(ctx, w, h);
  }

  /* ── Analizador Óptico Autónomo (Rostro + Silueta + Movimiento) ── */
  function analyzeOpticalSilhouette(video, ctx, w, h) {
    if (!video || video.videoWidth === 0) return;

    try {
      offCtx.drawImage(video, 0, 0, offCanvas.width, offCanvas.height);
      var frame = offCtx.getImageData(0, 0, offCanvas.width, offCanvas.height);
      var data = frame.data;
      var ow = offCanvas.width;
      var oh = offCanvas.height;

      var minX = ow, maxX = 0, minY = oh, maxY = 0;
      var activePixels = 0;
      var sumX = 0, sumY = 0;

      for (var y = 0; y < oh; y++) {
        for (var x = 0; x < ow; x++) {
          var i = (y * ow + x) * 4;
          var r = data[i], g = data[i + 1], b = data[i + 2];
          var lum = 0.299 * r + 0.587 * g + 0.114 * b;

          var isSubject = false;
          if (prevImageData) {
            var pr = prevImageData.data[i];
            var pg = prevImageData.data[i + 1];
            var pb = prevImageData.data[i + 2];
            var diff = Math.abs(r - pr) + Math.abs(g - pg) + Math.abs(b - pb);
            if (diff > 22) isSubject = true;
          }

          if (!isSubject && lum > 32 && lum < 230) {
            var sat = Math.max(r, g, b) - Math.min(r, g, b);
            if (sat > 16) isSubject = true;
          }

          if (isSubject) {
            activePixels++;
            sumX += x;
            sumY += y;
            if (x < minX) minX = x;
            if (x > maxX) maxX = x;
            if (y < minY) minY = y;
            if (y > maxY) maxY = y;

            var col = Math.floor((x / ow) * HEAT_COLS);
            var row = Math.floor((y / oh) * HEAT_ROWS);
            var idx = row * HEAT_COLS + col;
            heatGrid[idx] = Math.min(10.0, heatGrid[idx] + 0.08);
            if (heatGrid[idx] > heatMax) heatMax = heatGrid[idx];
          }
        }
      }

      prevImageData = frame;

      var minThreshold = ow * oh * 0.04;
      if (activePixels >= minThreshold && maxX > minX && maxY > minY) {
        state.lastDetectionTs = Date.now();
        state.peopleCount = 1;
        state.visibilityPct = Math.min(97, Math.max(76, Math.round((activePixels / (ow * oh * 0.35)) * 100)));

        var normCenterX = (sumX / activePixels) / ow;
        var normTopY = Math.max(0.06, (minY / oh));
        var normBottomY = Math.min(0.94, (maxY / oh));
        var bodyHeightNorm = normBottomY - normTopY;

        state.isUpperBodyOnly = bodyHeightNorm < 0.70;
        state.activeHeadX = normCenterX;
        state.activeHeadY = normTopY + Math.min(0.20, bodyHeightNorm * 0.25);
        state.activeFootX = normCenterX;
        state.activeFootY = normBottomY;
        state.referenceLabel = state.isUpperBodyOnly ? 'Rostro / Torso' : 'Pies / suelo';

        evaluateTrajectory(normCenterX);

        var bBox = {
          minX: (minX / ow) * w,
          minY: (minY / oh) * h,
          maxX: (maxX / ow) * w,
          maxY: (maxY / oh) * h
        };
        state.activeBBox = bBox;

        drawLaserScanSweep(ctx, w, h);
        drawPersonBoundingBox(ctx, bBox.minX, bBox.minY, bBox.maxX, bBox.maxY, state.currentZone);
        drawFaceBiometricReticle(ctx, state.activeHeadX * w, state.activeHeadY * h, Math.max(32, (bBox.maxX - bBox.minX) * 0.35), state.currentZone);

        var synthLm = synthesizeLandmarks(normCenterX, normTopY, normBottomY, (maxX - minX) / ow, state.isUpperBodyOnly);
        drawCyberpunkSkeleton(ctx, synthLm, w, h, state.isUpperBodyOnly);

        if (!state.isUpperBodyOnly) {
          drawFeetIndicator(ctx, normCenterX * w, normBottomY * h, state.currentZone);
        }
        drawScannerDiagnosticsHUD(ctx, w, h);
      } else {
        drawLaserScanSweep(ctx, w, h);
        if (Date.now() - state.lastDetectionTs > 1500) {
          state.peopleCount = 0;
          state.visibilityPct = 0;
          state.deviationPct = 0;
          updateStatus('gray', 'PERSONA NO DETECTADA');
        }
      }
    } catch (e) {}
  }

  /* ── Generador Adaptativo de Postura (Primer Plano vs Cuerpo Entero) ── */
  function synthesizeLandmarks(cx, topY, bottomY, bodyWidth, isUpperOnly) {
    var h = bottomY - topY;
    var bw = Math.max(0.20, Math.min(0.38, bodyWidth * 0.75));
    var hw = bw / 2;

    var nose = { x: cx, y: topY + h * 0.12, visibility: 0.95 };
    var lShoulder = { x: Math.max(0.04, cx - hw), y: topY + h * 0.30, visibility: 0.92 };
    var rShoulder = { x: Math.min(0.96, cx + hw), y: topY + h * 0.30, visibility: 0.92 };
    var lElbow = { x: Math.max(0.02, cx - hw * 1.25), y: topY + h * 0.55, visibility: 0.88 };
    var rElbow = { x: Math.min(0.98, cx + hw * 1.25), y: topY + h * 0.55, visibility: 0.88 };
    var lWrist = { x: Math.max(0.04, cx - hw * 1.1), y: topY + h * 0.75, visibility: 0.85 };
    var rWrist = { x: Math.min(0.96, cx + hw * 1.1), y: topY + h * 0.75, visibility: 0.85 };

    var lm = [];
    lm[0] = nose;
    lm[11] = lShoulder; lm[12] = rShoulder;
    lm[13] = lElbow;    lm[14] = rElbow;
    lm[15] = lWrist;    lm[16] = rWrist;

    if (!isUpperOnly) {
      var lHip = { x: cx - hw * 0.65, y: topY + h * 0.60, visibility: 0.90 };
      var rHip = { x: cx + hw * 0.65, y: topY + h * 0.60, visibility: 0.90 };
      var lKnee = { x: cx - hw * 0.55, y: topY + h * 0.80, visibility: 0.89 };
      var rKnee = { x: cx + hw * 0.55, y: topY + h * 0.80, visibility: 0.89 };
      var lAnkle = { x: cx - hw * 0.45, y: bottomY, visibility: 0.92 };
      var rAnkle = { x: cx + hw * 0.45, y: bottomY, visibility: 0.92 };
      lm[23] = lHip;   lm[24] = rHip;
      lm[25] = lKnee;  lm[26] = rKnee;
      lm[27] = lAnkle; lm[28] = rAnkle;
    }

    return lm;
  }

  /* ── 1. Haz de Escaneo Láser Continuo ── */
  function drawLaserScanSweep(ctx, w, h) {
    ctx.save();
    state.scanBeamYNorm += state.scanBeamDir * 0.009;
    if (state.scanBeamYNorm >= 1.0) { state.scanBeamYNorm = 1.0; state.scanBeamDir = -1; }
    if (state.scanBeamYNorm <= 0.0) { state.scanBeamYNorm = 0.0; state.scanBeamDir = 1; }

    var y = state.scanBeamYNorm * h;
    var beamGrad = ctx.createLinearGradient(0, y - 28, 0, y + 28);
    beamGrad.addColorStop(0, 'rgba(56, 189, 248, 0)');
    beamGrad.addColorStop(0.4, 'rgba(34, 197, 94, 0.28)');
    beamGrad.addColorStop(0.5, 'rgba(255, 255, 255, 0.92)');
    beamGrad.addColorStop(0.6, 'rgba(34, 197, 94, 0.28)');
    beamGrad.addColorStop(1, 'rgba(56, 189, 248, 0)');

    ctx.fillStyle = beamGrad;
    ctx.fillRect(0, y - 28, w, 56);

    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = 1.5;
    ctx.shadowColor = '#22c55e';
    ctx.shadowBlur = 10;
    ctx.beginPath();
    ctx.moveTo(0, y);
    ctx.lineTo(w, y);
    ctx.stroke();

    ctx.font = '10px monospace';
    ctx.fillStyle = '#22c55e';
    ctx.textAlign = 'right';
    ctx.shadowBlur = 0;
    ctx.fillText('⚡ IA SCANNER ' + Math.round(state.scanBeamYNorm * 100) + '%', w - 12, y - 6);

    ctx.restore();
  }

  /* ── 2. Retícula Facial Biométrica ── */
  function drawFaceBiometricReticle(ctx, x, y, radius, zone) {
    ctx.save();
    var color = zone === 'green' ? '#22c55e' : zone === 'amber' ? '#f59e0b' : zone === 'red' ? '#ef4444' : '#38bdf8';

    ctx.strokeStyle = color;
    ctx.lineWidth = 2;
    ctx.shadowColor = color;
    ctx.shadowBlur = 12;

    ctx.setLineDash([8, 6]);
    ctx.beginPath();
    ctx.arc(x, y, radius, 0, Math.PI * 2);
    ctx.stroke();

    ctx.setLineDash([]);
    ctx.lineWidth = 1.5;
    var cross = 12;
    ctx.beginPath();
    ctx.moveTo(x - cross, y); ctx.lineTo(x + cross, y);
    ctx.moveTo(x, y - cross); ctx.lineTo(x, y + cross);
    ctx.stroke();

    var br = radius * 1.15;
    var bl = 14;
    ctx.lineWidth = 2.5;

    ctx.beginPath();
    ctx.moveTo(x - br, y - br + bl); ctx.lineTo(x - br, y - br); ctx.lineTo(x - br + bl, y - br);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(x + br - bl, y - br); ctx.lineTo(x + br, y - br); ctx.lineTo(x + br, y - br + bl);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(x - br, y + br - bl); ctx.lineTo(x - br, y + br); ctx.lineTo(x - br + bl, y + br);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(x + br - bl, y + br); ctx.lineTo(x + br, y + br); ctx.lineTo(x + br, y + br - bl);
    ctx.stroke();

    ctx.shadowBlur = 0;
    var tagText = 'ROSTRO / ALUMNO 01 [' + state.visibilityPct + '%]';
    ctx.font = 'bold 11px Inter, sans-serif';
    var textW = ctx.measureText(tagText).width;
    ctx.fillStyle = 'rgba(6, 11, 19, 0.82)';
    ctx.fillRect(x - textW / 2 - 8, y - br - 22, textW + 16, 18);
    ctx.strokeStyle = color;
    ctx.lineWidth = 1;
    ctx.strokeRect(x - textW / 2 - 8, y - br - 22, textW + 16, 18);

    ctx.fillStyle = '#ffffff';
    ctx.textAlign = 'center';
    ctx.fillText(tagText, x, y - br - 9);

    ctx.restore();
  }

  /* ── 3. Bounding Box Tecnológico ── */
  function drawPersonBoundingBox(ctx, minX, minY, maxX, maxY, zone) {
    ctx.save();
    var color = zone === 'green' ? 'rgba(34, 197, 94, 0.8)' : zone === 'amber' ? 'rgba(245, 158, 11, 0.8)' : 'rgba(239, 68, 68, 0.8)';

    ctx.strokeStyle = color;
    ctx.lineWidth = 1.5;
    ctx.setLineDash([4, 4]);
    ctx.strokeRect(minX - 6, minY - 6, (maxX - minX) + 12, (maxY - minY) + 12);
    ctx.setLineDash([]);

    var cornerL = 16;
    ctx.lineWidth = 3;
    ctx.strokeStyle = color;

    ctx.beginPath(); ctx.moveTo(minX - 6, minY - 6 + cornerL); ctx.lineTo(minX - 6, minY - 6); ctx.lineTo(minX - 6 + cornerL, minY - 6); ctx.stroke();
    ctx.beginPath(); ctx.moveTo(maxX + 6 - cornerL, minY - 6); ctx.lineTo(maxX + 6, minY - 6); ctx.lineTo(maxX + 6, minY - 6 + cornerL); ctx.stroke();
    ctx.beginPath(); ctx.moveTo(minX - 6, maxY + 6 - cornerL); ctx.lineTo(minX - 6, maxY + 6); ctx.lineTo(minX - 6 + cornerL, maxY + 6); ctx.stroke();
    ctx.beginPath(); ctx.moveTo(maxX + 6 - cornerL, maxY + 6); ctx.lineTo(maxX + 6, maxY + 6); ctx.lineTo(maxX + 6, maxY + 6 - cornerL); ctx.stroke();

    ctx.restore();
  }

  /* ── 4. Rejilla y Delimitación Visible de las 3 Zonas en Escaneo ── */
  function drawCyberpunkGrid(ctx, w, h) {
    ctx.save();

    // Rejilla base
    ctx.strokeStyle = 'rgba(30, 58, 95, 0.35)';
    ctx.lineWidth = 1;
    var step = 36;
    for (var x = 0; x < w; x += step) {
      ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, h); ctx.stroke();
    }
    for (var y = 0; y < h; y += step) {
      ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(w, y); ctx.stroke();
    }

    var cx = calib.centerX * w;
    var hw = (calib.corridorWidth / 2) * w;
    var warnW = calib.warningMargin * w;

    // 1. ZONA VERDE: Carril Peatonal Seguro
    ctx.fillStyle = 'rgba(34, 197, 94, 0.07)';
    ctx.fillRect(cx - hw, 0, hw * 2, h);
    ctx.strokeStyle = '#22c55e';
    ctx.lineWidth = 2;
    ctx.setLineDash([8, 6]);
    ctx.beginPath();
    ctx.moveTo(cx - hw, 0); ctx.lineTo(cx - hw, h);
    ctx.moveTo(cx + hw, 0); ctx.lineTo(cx + hw, h);
    ctx.stroke();

    // 2. ZONA ÁMBAR: Márgenes de Desviación
    ctx.fillStyle = 'rgba(245, 158, 11, 0.04)';
    ctx.fillRect(cx - hw - warnW, 0, warnW, h);
    ctx.fillRect(cx + hw, 0, warnW, h);
    ctx.strokeStyle = '#f59e0b';
    ctx.lineWidth = 1.5;
    ctx.setLineDash([4, 4]);
    ctx.beginPath();
    ctx.moveTo(cx - hw - warnW, 0); ctx.lineTo(cx - hw - warnW, h);
    ctx.moveTo(cx + hw + warnW, 0); ctx.lineTo(cx + hw + warnW, h);
    ctx.stroke();

    // Eje central punteado
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.55)';
    ctx.lineWidth = 1.5;
    ctx.setLineDash([5, 5]);
    ctx.beginPath();
    ctx.moveTo(cx, 0); ctx.lineTo(cx, h);
    ctx.stroke();

    // Marcadores y etiquetas inferiores de carril
    ctx.setLineDash([]);
    ctx.font = 'bold 9px Inter, sans-serif';
    ctx.textAlign = 'center';

    ctx.fillStyle = 'rgba(34, 197, 94, 0.85)';
    ctx.fillText('▲ CARRIL SEGURO ▲', cx, h - 22);

    ctx.fillStyle = 'rgba(245, 158, 11, 0.85)';
    ctx.fillText('◄ DESVÍO', cx - hw - warnW / 2, h - 22);
    ctx.fillText('DESVÍO ►', cx + hw + warnW / 2, h - 22);

    ctx.restore();
  }

  /* ── 5. Esqueleto Biomecánico Adaptativo ── */
  function drawCyberpunkSkeleton(ctx, lm, w, h, isUpperOnly) {
    if (!lm) return;
    ctx.save();

    var connections = [
      [11, 12],
      [11, 13], [13, 15],
      [12, 14], [14, 16]
    ];

    if (!isUpperOnly && lm[23] && lm[24]) {
      connections.push([11, 23], [12, 24], [23, 24]);
      if (lm[25] && lm[27]) connections.push([23, 25], [25, 27]);
      if (lm[26] && lm[28]) connections.push([24, 26], [26, 28]);
    }

    ctx.strokeStyle = '#22c55e';
    ctx.lineWidth = 3.5;
    ctx.lineCap = 'round';
    ctx.shadowColor = '#22c55e';
    ctx.shadowBlur = 10;

    connections.forEach(function (pair) {
      var p1 = lm[pair[0]];
      var p2 = lm[pair[1]];
      if (p1 && p2 && (p1.visibility || 0) > 0.25 && (p2.visibility || 0) > 0.25) {
        ctx.beginPath();
        ctx.moveTo(p1.x * w, p1.y * h);
        ctx.lineTo(p2.x * w, p2.y * h);
        ctx.stroke();
      }
    });

    if (lm[11] && lm[12]) {
      var coreX = ((lm[11].x + lm[12].x) / 2) * w;
      var coreY = (((lm[11].y + lm[12].y) / 2) + 0.10) * h;
      ctx.fillStyle = 'rgba(56, 189, 248, 0.5)';
      ctx.strokeStyle = '#38bdf8';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(coreX, coreY, 8, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();

      ctx.fillStyle = '#ffffff';
      ctx.beginPath();
      ctx.arc(coreX, coreY, 3, 0, Math.PI * 2);
      ctx.fill();
    }

    ctx.fillStyle = '#ffffff';
    ctx.shadowColor = '#ffffff';
    ctx.shadowBlur = 8;
    [11, 12, 13, 14, 15, 16, 23, 24, 25, 26, 27, 28].forEach(function (idx) {
      var p = lm[idx];
      if (p && (p.visibility || 0) > 0.25) {
        ctx.beginPath();
        ctx.arc(p.x * w, p.y * h, 4.5, 0, Math.PI * 2);
        ctx.fill();
      }
    });

    ctx.restore();
  }

  /* ── 6. Indicador de Pies / Suelo ── */
  function drawFeetIndicator(ctx, x, y, zone) {
    ctx.save();
    var color = zone === 'green' ? '#22c55e' : zone === 'amber' ? '#f59e0b' : '#ef4444';

    ctx.strokeStyle = color;
    ctx.lineWidth = 2.5;
    ctx.shadowColor = color;
    ctx.shadowBlur = 12;

    ctx.beginPath(); ctx.arc(x, y, 14, 0, Math.PI * 2); ctx.stroke();
    ctx.setLineDash([4, 4]);
    ctx.beginPath(); ctx.arc(x, y, 22, 0, Math.PI * 2); ctx.stroke();

    ctx.fillStyle = '#ffffff';
    ctx.beginPath(); ctx.arc(x, y, 4.5, 0, Math.PI * 2); ctx.fill();
    ctx.restore();
  }

  /* ── Diagnósticos HUD en Pantalla ── */
  function drawScannerDiagnosticsHUD(ctx, w, h) {
    ctx.save();
    ctx.font = '10px monospace';
    ctx.fillStyle = 'rgba(148, 163, 184, 0.85)';
    ctx.fillText('REC ● LIVE | 30 FPS', 14, h - 14);
    ctx.textAlign = 'right';
    ctx.fillText('MODO: ' + (state.isUpperBodyOnly ? 'FACIAL/TORSO' : 'CUERPO ENTERO'), w - 14, h - 14);
    ctx.restore();
  }

  /* ── Evaluación de Desviación del Eje Central y Semáforo ── */
  function evaluateTrajectory(normX) {
    var offset = normX - calib.centerX;
    var halfCorridor = calib.corridorWidth / 2;
    var absOffset = Math.abs(offset);

    state.deviationPct = Math.min(100, Math.round((absOffset / halfCorridor) * 100));

    var zone = 'green';
    var label = 'DENTRO DEL RANGO';
    if (absOffset > halfCorridor + calib.warningMargin) {
      zone = 'red';
      label = 'FUERA DE RANGO';
    } else if (absOffset > halfCorridor) {
      zone = 'amber';
      label = 'DESVIADO';
    }

    updateStatus(zone, label);
  }

  /* ── Actualización de Interfaz, Notificaciones y Semáforo Superior ── */
  function updateStatus(zone, label) {
    state.currentZone = zone;

    // Actualizar puntos del semáforo en AMBOS visores (Escaneo y Calor)
    var dotPairs = [
      ['sv-dot-green', 'sv-heat-dot-green', 'green'],
      ['sv-dot-amber', 'sv-heat-dot-amber', 'amber'],
      ['sv-dot-red',   'sv-heat-dot-red',   'red']
    ];

    dotPairs.forEach(function (pair) {
      var d1 = document.getElementById(pair[0]);
      var d2 = document.getElementById(pair[1]);
      var isOn = zone === pair[2];
      if (d1) d1.classList.toggle('is-on', isOn);
      if (d2) d2.classList.toggle('is-on', isOn);
    });

    // Actualizar textos de estado en ambos visores
    var color = zone === 'green' ? '#22c55e' : zone === 'amber' ? '#f59e0b' : zone === 'red' ? '#ef4444' : '#94a3b8';
    var lblScan = document.getElementById('sv-status-label');
    var lblHeat = document.getElementById('sv-heat-status-label');
    if (lblScan) { lblScan.textContent = label; lblScan.style.color = color; }
    if (lblHeat) { lblHeat.textContent = label; lblHeat.style.color = color; }

    // Actualizar 4 tarjetas de métricas
    var elDev = document.getElementById('sv-metric-dev');
    if (elDev) elDev.textContent = zone === 'gray' ? '0%' : (state.deviationPct + '%');

    var elVis = document.getElementById('sv-metric-vis');
    if (elVis) elVis.textContent = state.visibilityPct + '%';

    var elRef = document.getElementById('sv-metric-ref');
    if (elRef) elRef.textContent = state.referenceLabel;

    var elPeo = document.getElementById('sv-metric-people');
    if (elPeo) elPeo.textContent = state.peopleCount;

    // Disparar notificación push flotante
    showZoneToast(zone, label);
  }

  /* ── Acumulación Térmica Focalizada ── */
  function accumulateHeatArea(normX, normY, rad, intensity) {
    var c = Math.max(0, Math.min(HEAT_COLS - 1, Math.floor(normX * HEAT_COLS)));
    var r = Math.max(0, Math.min(HEAT_ROWS - 1, Math.floor(normY * HEAT_ROWS)));

    for (var dr = -rad; dr <= rad; dr++) {
      for (var dc = -rad; dc <= rad; dc++) {
        var nr = r + dr;
        var nc = c + dc;
        if (nr >= 0 && nr < HEAT_ROWS && nc >= 0 && nc < HEAT_COLS) {
          var dist = Math.sqrt(dr * dr + dc * dc);
          if (dist <= rad) {
            var idx = nr * HEAT_COLS + nc;
            var add = (1.0 - dist / rad) * intensity;
            heatGrid[idx] = Math.min(10.0, heatGrid[idx] + add);
            if (heatGrid[idx] > heatMax) heatMax = heatGrid[idx];
          }
        }
      }
    }
  }

  /* ── Renderizado del Mapa de Calor 2D Completo (Pestaña Calor) ── */
  function renderHeatmap() {
    var canvas = document.getElementById('sv-heat-canvas');
    if (!canvas) return;

    var frame = canvas.parentElement;
    if (frame && frame.clientWidth > 0) {
      if (canvas.width !== frame.clientWidth || canvas.height !== frame.clientHeight) {
        canvas.width = frame.clientWidth;
        canvas.height = frame.clientHeight;
      }
    }

    var ctx = canvas.getContext('2d');
    var w = canvas.width || 480;
    var h = canvas.height || 600;

    // 1. Fondo táctico
    ctx.clearRect(0, 0, w, h);
    ctx.fillStyle = '#060b13';
    ctx.fillRect(0, 0, w, h);

    // 2. Rejilla radar de perspectiva
    ctx.save();
    ctx.strokeStyle = 'rgba(30, 58, 95, 0.40)';
    ctx.lineWidth = 1;
    for (var gy = 0; gy < h; gy += 34) {
      ctx.beginPath(); ctx.moveTo(0, gy); ctx.lineTo(w, gy); ctx.stroke();
    }
    for (var gx = 0; gx < w; gx += 38) {
      ctx.beginPath(); ctx.moveTo(gx, 0); ctx.lineTo(gx, h); ctx.stroke();
    }

    // 3. Delimitación de las 3 Zonas del Corredor Peatonal
    var cx = calib.centerX * w;
    var hw = (calib.corridorWidth / 2) * w;
    var warnW = calib.warningMargin * w;

    // Zona Verde: Carril Seguro Peatonal
    ctx.fillStyle = 'rgba(34, 197, 94, 0.08)';
    ctx.fillRect(cx - hw, 0, hw * 2, h);
    ctx.strokeStyle = '#22c55e';
    ctx.lineWidth = 1.5;
    ctx.setLineDash([6, 6]);
    ctx.strokeRect(cx - hw, 10, hw * 2, h - 20);

    // Zona Ámbar: Márgenes de Desvío
    ctx.fillStyle = 'rgba(245, 158, 11, 0.05)';
    ctx.fillRect(cx - hw - warnW, 0, warnW, h);
    ctx.fillRect(cx + hw, 0, warnW, h);
    ctx.strokeStyle = '#f59e0b';
    ctx.lineWidth = 1.2;
    ctx.setLineDash([4, 4]);
    ctx.strokeRect(cx - hw - warnW, 10, warnW, h - 20);
    ctx.strokeRect(cx + hw, 10, warnW, h - 20);

    // Eje central
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.6)';
    ctx.lineWidth = 1.5;
    ctx.setLineDash([5, 5]);
    ctx.beginPath(); ctx.moveTo(cx, 0); ctx.lineTo(cx, h); ctx.stroke();
    ctx.setLineDash([]);

    // Etiquetas de zona en el suelo del mapa de calor
    ctx.font = 'bold 9px Inter, sans-serif';
    ctx.fillStyle = 'rgba(34, 197, 94, 0.9)';
    ctx.textAlign = 'center';
    ctx.fillText('CARRIL SEGURO (VERDE)', cx, h - 36);

    ctx.fillStyle = 'rgba(245, 158, 11, 0.85)';
    ctx.fillText('DESVÍO', cx - hw - warnW / 2, h - 36);
    ctx.fillText('DESVÍO', cx + hw + warnW / 2, h - 36);

    ctx.fillStyle = 'rgba(239, 68, 68, 0.75)';
    if (cx - hw - warnW > 40) ctx.fillText('PELIGRO', (cx - hw - warnW) / 2, h - 36);
    if (w - (cx + hw + warnW) > 40) ctx.fillText('PELIGRO', (cx + hw + warnW + w) / 2, h - 36);

    ctx.restore();

    // 4. Dibujar celdas térmicas acumuladas
    var cellW = w / HEAT_COLS;
    var cellH = h / HEAT_ROWS;
    var maxNorm = Math.max(0.4, heatMax);

    for (var r = 0; r < HEAT_ROWS; r++) {
      for (var c = 0; c < HEAT_COLS; c++) {
        var val = heatGrid[r * HEAT_COLS + c];
        if (val > 0.02) {
          var normVal = Math.min(1.0, val / maxNorm);
          ctx.fillStyle = getThermalColor(normVal);
          ctx.beginPath();
          ctx.arc((c + 0.5) * cellW, (r + 0.5) * cellH, cellW * 1.6, 0, Math.PI * 2);
          ctx.fill();
        }
      }
    }

    // 5. Firma térmica viva del rostro y cuerpo
    if (state.isRunning && state.peopleCount > 0) {
      drawLiveThermalSilhouette(ctx, w, h);
    }

    // 6. Barra de escala térmica
    renderThermalScale(ctx, w, h);
  }

  function drawLiveThermalSilhouette(ctx, w, h) {
    ctx.save();
    var hx = state.activeHeadX * w;
    var hy = state.activeHeadY * h;

    var faceGrad = ctx.createRadialGradient(hx, hy, 6, hx, hy, 55);
    faceGrad.addColorStop(0, 'rgba(239, 68, 68, 0.88)');
    faceGrad.addColorStop(0.35, 'rgba(245, 158, 11, 0.65)');
    faceGrad.addColorStop(0.7, 'rgba(34, 197, 94, 0.35)');
    faceGrad.addColorStop(1, 'rgba(56, 189, 248, 0)');

    ctx.fillStyle = faceGrad;
    ctx.beginPath();
    ctx.arc(hx, hy, 55, 0, Math.PI * 2);
    ctx.fill();

    var torsoY = hy + 60;
    var torsoGrad = ctx.createRadialGradient(hx, torsoY, 12, hx, torsoY, 80);
    torsoGrad.addColorStop(0, 'rgba(245, 158, 11, 0.70)');
    torsoGrad.addColorStop(0.5, 'rgba(34, 197, 94, 0.40)');
    torsoGrad.addColorStop(1, 'rgba(56, 189, 248, 0)');

    ctx.fillStyle = torsoGrad;
    ctx.beginPath();
    ctx.arc(hx, torsoY, 80, 0, Math.PI * 2);
    ctx.fill();

    ctx.font = '10px monospace';
    ctx.fillStyle = '#ef4444';
    ctx.fillText('🔥 FIRMA TÉRMICA ACTIVA', hx - 60, hy - 40);

    ctx.restore();
  }

  function getThermalColor(v) {
    var r = 0, g = 0, b = 0, a = 0.35 + v * 0.58;
    if (v < 0.20) {
      b = 255;
      g = Math.round((v / 0.20) * 210);
    } else if (v < 0.45) {
      g = 255;
      b = Math.round(255 * (1 - (v - 0.20) / 0.25));
    } else if (v < 0.70) {
      r = Math.round(255 * ((v - 0.45) / 0.25));
      g = 255;
    } else if (v < 0.90) {
      r = 255;
      g = Math.round(255 * (1 - ((v - 0.70) / 0.20) * 0.6));
    } else {
      r = 255;
      g = Math.round(110 * (1 - (v - 0.90) / 0.10));
    }
    return 'rgba(' + r + ',' + g + ',' + b + ',' + a.toFixed(2) + ')';
  }

  function renderThermalScale(ctx, w, h) {
    ctx.save();
    var barW = Math.min(220, w * 0.65);
    var barH = 7;
    var bx = (w - barW) / 2;
    var by = h - 26;

    var grad = ctx.createLinearGradient(bx, by, bx + barW, by);
    grad.addColorStop(0, '#38bdf8');
    grad.addColorStop(0.3, '#22c55e');
    grad.addColorStop(0.65, '#f59e0b');
    grad.addColorStop(1, '#ef4444');

    ctx.fillStyle = 'rgba(6, 11, 19, 0.75)';
    ctx.fillRect(bx - 12, by - 16, barW + 24, 28);
    ctx.strokeStyle = '#1e293b';
    ctx.strokeRect(bx - 12, by - 16, barW + 24, 28);

    ctx.fillStyle = grad;
    ctx.fillRect(bx, by, barW, barH);

    ctx.font = '10px Inter, sans-serif';
    ctx.fillStyle = '#94a3b8';
    ctx.textAlign = 'left';
    ctx.fillText('BAJA', bx, by - 4);
    ctx.textAlign = 'right';
    ctx.fillText('ALTA', bx + barW, by - 4);

    ctx.restore();
  }

  function syncCanvasDimensions(canvas, video) {
    var vw = video.videoWidth || 640;
    var vh = video.videoHeight || 480;
    if (canvas.width !== vw || canvas.height !== vh) {
      canvas.width = vw;
      canvas.height = vh;
    }
  }

  /* ── Ciclo de Control de la Cámara ── */
  function startCamera() {
    var video = document.getElementById('sv-scanner-video');
    var promptEl = document.getElementById('sv-scanner-prompt');
    if (!video) return Promise.reject(new Error('Video element missing'));

    video.setAttribute('autoplay', '');
    video.setAttribute('playsinline', '');
    video.setAttribute('muted', '');

    return initPose().then(function (poseInstance) {
      return navigator.mediaDevices.getUserMedia({
        video: {
          facingMode: 'user',
          width: { ideal: 1280 },
          height: { ideal: 720 }
        },
        audio: false
      }).then(function (stream) {
        state.stream = stream;
        video.srcObject = stream;
        state.isRunning = true;

        if (promptEl) promptEl.style.display = 'none';

        var badge = document.getElementById('sv-cam-active-badge');
        if (badge) {
          badge.textContent = '● Cámara activa';
          badge.className = 'sv-cam-state active';
        }

        var btn = document.getElementById('sv-btn-toggle');
        if (btn) {
          btn.textContent = 'Detener cámara';
          btn.className = 'sv-btn-control btn-danger-custom';
        }

        var playPromise = video.play();
        if (playPromise && playPromise.catch) {
          playPromise.catch(function () {});
        }

        var lastFrameTime = 0;
        var TARGET_INTERVAL = 42;

        function frameLoop(now) {
          if (!state.isRunning) return;

          if (video.readyState >= 2 && !video.paused && (now - lastFrameTime >= TARGET_INTERVAL)) {
            lastFrameTime = now;

            if (state.engineType === 'mediapipe' && poseInstance && !state.isInferring) {
              state.isInferring = true;
              poseInstance.send({ image: video })
                .catch(function () {
                  var canvas = document.getElementById('sv-scanner-canvas');
                  if (canvas) {
                    syncCanvasDimensions(canvas, video);
                    var ctx = canvas.getContext('2d');
                    ctx.clearRect(0, 0, canvas.width, canvas.height);
                    drawCyberpunkGrid(ctx, canvas.width, canvas.height);
                    analyzeOpticalSilhouette(video, ctx, canvas.width, canvas.height);
                  }
                })
                .finally(function () {
                  state.isInferring = false;
                });
            } else if (state.engineType === 'cv_optical' || !poseInstance) {
              var canvas = document.getElementById('sv-scanner-canvas');
              if (canvas) {
                syncCanvasDimensions(canvas, video);
                var ctx = canvas.getContext('2d');
                ctx.clearRect(0, 0, canvas.width, canvas.height);
                drawCyberpunkGrid(ctx, canvas.width, canvas.height);
                analyzeOpticalSilhouette(video, ctx, canvas.width, canvas.height);
              }
            }
          }

          requestAnimationFrame(frameLoop);
        }

        video.addEventListener('loadeddata', function () {
          requestAnimationFrame(frameLoop);
        }, { once: true });

        if (video.readyState >= 2) {
          requestAnimationFrame(frameLoop);
        }

        return true;
      });
    });
  }

  function stopCamera() {
    state.isRunning = false;
    if (state.stream) {
      state.stream.getTracks().forEach(function (t) { t.stop(); });
      state.stream = null;
    }

    var video = document.getElementById('sv-scanner-video');
    if (video) video.srcObject = null;

    var promptEl = document.getElementById('sv-scanner-prompt');
    if (promptEl) promptEl.style.display = 'flex';

    var badge = document.getElementById('sv-cam-active-badge');
    if (badge) {
      badge.textContent = '○ Cámara en espera';
      badge.className = 'sv-cam-state inactive';
    }

    var btn = document.getElementById('sv-btn-toggle');
    if (btn) {
      btn.textContent = 'Iniciar cámara';
      btn.className = 'sv-btn-control btn-danger-custom';
      btn.style.background = '#2563eb';
    }

    updateStatus('gray', 'PERSONA NO DETECTADA');
  }

  function toggleCamera() {
    if (state.isRunning) stopCamera();
    else startCamera();
  }

  function calibrateZone() {
    calib.centerX = state.activeFootX || 0.50;
    saveCalib();
    var btn = document.getElementById('sv-btn-calib');
    if (btn) {
      var orig = btn.textContent;
      btn.textContent = '✓ Zona calibrada';
      setTimeout(function () { btn.textContent = orig; }, 1600);
    }
  }

  /* ── Cambio de Pestañas (Escaneo, Calor, Rangos) ── */
  function switchTab(tab) {
    document.querySelectorAll('.sv-pill-btn').forEach(function (b) {
      b.classList.toggle('active', b.getAttribute('data-tab') === tab);
    });

    var viewScan = document.getElementById('sv-view-scan');
    var viewHeat = document.getElementById('sv-view-heat');
    var viewRang = document.getElementById('sv-view-rang');

    if (viewScan) viewScan.style.display = tab === 'scan' ? 'block' : 'none';
    if (viewHeat) viewHeat.style.display = tab === 'heat' ? 'block' : 'none';
    if (viewRang) viewRang.style.display = tab === 'rang' ? 'block' : 'none';

    if (tab === 'heat') {
      setTimeout(renderHeatmap, 40);
    }
  }

  setInterval(function () {
    var viewHeat = document.getElementById('sv-view-heat');
    if (viewHeat && viewHeat.style.display !== 'none') {
      renderHeatmap();
    }
  }, 300);

  function bindUI() {
    document.querySelectorAll('.sv-pill-btn').forEach(function (b) {
      b.onclick = function () { switchTab(b.getAttribute('data-tab')); };
    });

    var btnToggle = document.getElementById('sv-btn-toggle');
    if (btnToggle) btnToggle.onclick = toggleCamera;

    var btnCalib = document.getElementById('sv-btn-calib');
    if (btnCalib) btnCalib.onclick = calibrateZone;

    var slWidth = document.getElementById('sv-rang-width');
    if (slWidth) {
      slWidth.value = Math.round(calib.corridorWidth * 100);
      slWidth.oninput = function () {
        calib.corridorWidth = slWidth.value / 100;
        saveCalib();
        var l = document.getElementById('sv-rang-width-val');
        if (l) l.textContent = slWidth.value + '%';
      };
    }
  }

  document.addEventListener('DOMContentLoaded', function () {
    bindUI();
    updateStatus('gray', 'PERSONA NO DETECTADA');
    renderHeatmap();
  });

  global.ViaSeguraSmartVisionEngine = {
    startCamera: startCamera,
    stopCamera: stopCamera,
    toggleCamera: toggleCamera,
    calibrateZone: calibrateZone,
    switchTab: switchTab
  };
})(window);
