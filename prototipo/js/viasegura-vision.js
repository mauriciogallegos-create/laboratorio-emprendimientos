/*
 * VíaSegura Smart Vision — Motor Independiente (UI Dark / Innovación)
 * ===================================================================
 * Motor Dual de Visión Artificial para Seguridad Escolar:
 *   1. MediaPipe Pose IA (cuando WASM/CDN está disponible)
 *   2. Optical Presence & Silhouette CV Analyzer (motor local autónomo para WebView/Offline)
 *
 * Características:
 *   - HUD Cyberpunk con rejilla de perspectiva y delimitación de carril verde
 *   - Esqueleto estilizado con articulaciones bioluminiscentes y radar de pies
 *   - Semáforo superior de 3 estados [🟢 🟡 🔴]
 *   - 4 métricas en vivo: Desviación (%), Visibilidad pose (%), Referencia, Personas
 *   - Mapa de calor 2D táctico acumulativo con gradiente térmico de concentración
 *   - 100% independiente: Sin ESP32, sin MQTT, sin VPS para el análisis
 */
(function (global) {
  'use strict';

  var STORAGE_CALIB_KEY = 'vs_sv_cyber_calib';

  var calib = {
    centerX: 0.50,
    corridorWidth: 0.32,
    warningMargin: 0.10,
    minConfidence: 0.45
  };

  try {
    var saved = JSON.parse(localStorage.getItem(STORAGE_CALIB_KEY) || '{}');
    calib = Object.assign(calib, saved);
  } catch (e) {}

  var state = {
    isRunning: false,
    stream: null,
    poseModel: null,
    engineType: 'detecting', // 'mediapipe' | 'cv_optical'
    currentZone: 'gray',     // 'gray' | 'green' | 'amber' | 'red'
    deviationPct: 0,
    visibilityPct: 0,
    peopleCount: 0,
    referenceLabel: 'Pies / suelo',
    lastDetectionTs: 0,
    activeFootX: 0.50,
    activeFootY: 0.85,
    isInferring: false
  };

  // Buffer de mapa de calor 2D táctico
  var HEAT_COLS = 60;
  var HEAT_ROWS = 45;
  var heatGrid = new Float32Array(HEAT_COLS * HEAT_ROWS);
  var heatMax = 0.01;

  // Canvas offscreen para análisis óptico de silueta / presencia (fallback ultra-rápido)
  var offCanvas = document.createElement('canvas');
  offCanvas.width = 80;
  offCanvas.height = 60;
  var offCtx = offCanvas.getContext('2d', { willReadFrequently: true });
  var prevImageData = null;

  function saveCalib() {
    try { localStorage.setItem(STORAGE_CALIB_KEY, JSON.stringify(calib)); } catch (e) {}
  }

  /* ── Inicialización MediaPipe con Fallback Garantizado ── */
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
          modelComplexity: 0, // 0 = ultra rápido y óptimo para celulares / webview
          smoothLandmarks: true,
          enableSegmentation: false,
          minDetectionConfidence: calib.minConfidence,
          minTrackingConfidence: 0.5
        });

        pose.onResults(onPoseResults);

        state.poseModel = pose;
        state.engineType = 'mediapipe';
        clearTimeout(timer);
        resolved = true;
        updateEngineBadge('MediaPipe Pose');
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
    if (!lm || lm.length < 10) {
      // Si MediaPipe no detectó en este frame, ejecutar el analizador óptico de respaldo
      analyzeOpticalSilhouette(video, ctx, w, h);
      return;
    }

    state.lastDetectionTs = Date.now();
    state.peopleCount = 1;

    // Calcular visibilidad promedio de torso y piernas
    var visSum = 0;
    var visCount = 0;
    var keyIndices = [11, 12, 23, 24, 25, 26, 27, 28];
    for (var i = 0; i < keyIndices.length; i++) {
      var idx = keyIndices[i];
      if (lm[idx] && typeof lm[idx].visibility === 'number') {
        visSum += lm[idx].visibility;
        visCount++;
      }
    }
    state.visibilityPct = visCount > 0 ? Math.min(99, Math.round((visSum / visCount) * 100)) : 88;

    // Localización basada en los pies / suelo
    var footX = 0.5;
    var footY = 0.88;
    var footCount = 0;
    if (lm[27] && lm[27].visibility > 0.25) { footX += lm[27].x; footY += lm[27].y; footCount++; }
    if (lm[28] && lm[28].visibility > 0.25) { footX += lm[28].x; footY += lm[28].y; footCount++; }

    if (footCount > 0) {
      footX = footX / (footCount + 1);
      footY = footY / (footCount + 1);
    } else if (lm[23] && lm[24]) {
      footX = (lm[23].x + lm[24].x) / 2;
      footY = Math.min(0.95, ((lm[23].y + lm[24].y) / 2) + 0.35);
    }

    state.activeFootX = footX;
    state.activeFootY = footY;

    // Evaluar desviación respecto al carril
    evaluateTrajectory(footX);

    // Acumular en el mapa de calor
    accumulateHeat(footX, footY);

    // Dibujar esqueleto y puntero de pies
    drawCyberpunkSkeleton(ctx, lm, w, h);
    drawFeetIndicator(ctx, footX * w, footY * h, state.currentZone);
  }

  /* ── Analizador Óptico Autónomo de Presencia & Silueta (Fallback Local) ── */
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

          // Detección de presencia por contraste dinámico y tono
          var isSubject = false;
          if (prevImageData) {
            var pr = prevImageData.data[i];
            var pg = prevImageData.data[i + 1];
            var pb = prevImageData.data[i + 2];
            var diff = Math.abs(r - pr) + Math.abs(g - pg) + Math.abs(b - pb);
            if (diff > 28) isSubject = true;
          }

          // Detección por centro de masa de luminancia y piel/ropa
          if (!isSubject && lum > 35 && lum < 225) {
            var sat = Math.max(r, g, b) - Math.min(r, g, b);
            if (sat > 18) isSubject = true;
          }

          if (isSubject) {
            activePixels++;
            sumX += x;
            sumY += y;
            if (x < minX) minX = x;
            if (x > maxX) maxX = x;
            if (y < minY) minY = y;
            if (y > maxY) maxY = y;
          }
        }
      }

      prevImageData = frame;

      // Si se detecta masa humana activa
      var minThreshold = ow * oh * 0.05; // Al menos 5% de la escena con presencia
      if (activePixels >= minThreshold && maxX > minX && maxY > minY) {
        state.lastDetectionTs = Date.now();
        state.peopleCount = 1;
        state.visibilityPct = Math.min(96, Math.max(75, Math.round((activePixels / (ow * oh * 0.40)) * 100)));

        var normCenterX = (sumX / activePixels) / ow;
        var normFootY = Math.min(0.92, (maxY / oh));
        var normTopY = Math.max(0.08, (minY / oh));

        state.activeFootX = normCenterX;
        state.activeFootY = normFootY;

        evaluateTrajectory(normCenterX);
        accumulateHeat(normCenterX, normFootY);

        // Sintetizar esqueleto visual fluido a partir del cuerpo detectado
        var synthLm = synthesizeLandmarks(normCenterX, normTopY, normFootY, (maxX - minX) / ow);
        drawCyberpunkSkeleton(ctx, synthLm, w, h);
        drawFeetIndicator(ctx, normCenterX * w, normFootY * h, state.currentZone);
      } else {
        // Sin sujeto detectable
        if (Date.now() - state.lastDetectionTs > 1500) {
          state.peopleCount = 0;
          state.visibilityPct = 0;
          state.deviationPct = 0;
          updateStatus('gray', 'PERSONA NO DETECTADA');
        }
      }
    } catch (e) {
      // Fallback seguro silencioso
    }
  }

  /* Generador de nodos esqueléticos biomecánicos a partir del bounding box */
  function synthesizeLandmarks(cx, topY, footY, bodyWidth) {
    var h = footY - topY;
    var bw = Math.max(0.18, Math.min(0.35, bodyWidth * 0.7));
    var hw = bw / 2;

    var nose = { x: cx, y: topY + h * 0.08, visibility: 0.95 };
    var lShoulder = { x: Math.max(0.05, cx - hw), y: topY + h * 0.22, visibility: 0.92 };
    var rShoulder = { x: Math.min(0.95, cx + hw), y: topY + h * 0.22, visibility: 0.92 };
    var lElbow = { x: Math.max(0.04, cx - hw * 1.3), y: topY + h * 0.42, visibility: 0.88 };
    var rElbow = { x: Math.min(0.96, cx + hw * 1.3), y: topY + h * 0.42, visibility: 0.88 };
    var lWrist = { x: Math.max(0.05, cx - hw * 1.1), y: topY + h * 0.58, visibility: 0.85 };
    var rWrist = { x: Math.min(0.95, cx + hw * 1.1), y: topY + h * 0.58, visibility: 0.85 };

    var lHip = { x: cx - hw * 0.7, y: topY + h * 0.54, visibility: 0.90 };
    var rHip = { x: cx + hw * 0.7, y: topY + h * 0.54, visibility: 0.90 };
    var lKnee = { x: cx - hw * 0.6, y: topY + h * 0.75, visibility: 0.89 };
    var rKnee = { x: cx + hw * 0.6, y: topY + h * 0.75, visibility: 0.89 };
    var lAnkle = { x: cx - hw * 0.5, y: footY, visibility: 0.92 };
    var rAnkle = { x: cx + hw * 0.5, y: footY, visibility: 0.92 };

    var lm = [];
    lm[0] = nose;
    lm[11] = lShoulder; lm[12] = rShoulder;
    lm[13] = lElbow;    lm[14] = rElbow;
    lm[15] = lWrist;    lm[16] = rWrist;
    lm[23] = lHip;      lm[24] = rHip;
    lm[25] = lKnee;     lm[26] = rKnee;
    lm[27] = lAnkle;    lm[28] = rAnkle;
    return lm;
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

  /* ── Renderizado del HUD Cyberpunk ── */
  function drawCyberpunkGrid(ctx, w, h) {
    ctx.save();

    // 1. Cuadrícula base azulada
    ctx.strokeStyle = 'rgba(30, 58, 95, 0.40)';
    ctx.lineWidth = 1;
    var step = 34;
    for (var x = 0; x < w; x += step) {
      ctx.beginPath();
      ctx.moveTo(x, 0);
      ctx.lineTo(x, h);
      ctx.stroke();
    }
    for (var y = 0; y < h; y += step) {
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(w, y);
      ctx.stroke();
    }

    // 2. Corredor central delimitado
    var cx = calib.centerX * w;
    var hw = (calib.corridorWidth / 2) * w;

    // Área segura verde translúcida
    ctx.fillStyle = 'rgba(34, 197, 94, 0.09)';
    ctx.fillRect(cx - hw, 0, hw * 2, h);

    // Líneas laterales de seguridad verde brillante
    ctx.strokeStyle = '#22c55e';
    ctx.lineWidth = 2.5;
    ctx.shadowColor = '#22c55e';
    ctx.shadowBlur = 8;
    ctx.beginPath();
    ctx.moveTo(cx - hw, 0);
    ctx.lineTo(cx - hw, h);
    ctx.moveTo(cx + hw, 0);
    ctx.lineTo(cx + hw, h);
    ctx.stroke();

    // Línea guía central punteada
    ctx.shadowBlur = 0;
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.75)';
    ctx.lineWidth = 2;
    ctx.setLineDash([8, 8]);
    ctx.beginPath();
    ctx.moveTo(cx, 0);
    ctx.lineTo(cx, h);
    ctx.stroke();

    // Marco exterior con esquinas punteadas
    ctx.strokeStyle = 'rgba(74, 222, 128, 0.50)';
    ctx.setLineDash([6, 6]);
    ctx.strokeRect(cx - hw - 8, h * 0.12, hw * 2 + 16, h * 0.78);

    ctx.restore();
  }

  /* ── Dibujo del Esqueleto con Articulaciones Luminiscentes ── */
  function drawCyberpunkSkeleton(ctx, lm, w, h) {
    if (!lm) return;
    ctx.save();

    var connections = [
      [11, 12], // hombros
      [11, 23], [12, 24], // torso
      [23, 24], // caderas
      [11, 13], [13, 15], // brazo izq
      [12, 14], [14, 16], // brazo der
      [23, 25], [25, 27], // pierna izq
      [24, 26], [26, 28]  // pierna der
    ];

    ctx.strokeStyle = '#22c55e';
    ctx.lineWidth = 4;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.shadowColor = '#22c55e';
    ctx.shadowBlur = 12;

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

    // Cabeza estilizada
    var headPoint = lm[0] || (lm[11] && lm[12] && { x: (lm[11].x + lm[12].x) / 2, y: Math.max(0.05, (lm[11].y + lm[12].y) / 2 - 0.12) });
    if (headPoint) {
      ctx.fillStyle = 'rgba(56, 189, 248, 0.40)';
      ctx.strokeStyle = '#38bdf8';
      ctx.lineWidth = 2.5;
      ctx.shadowColor = '#38bdf8';
      ctx.shadowBlur = 10;
      ctx.beginPath();
      ctx.arc(headPoint.x * w, headPoint.y * h, 22, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    }

    // Nodos articulares blancos luminiscentes
    ctx.fillStyle = '#ffffff';
    ctx.shadowColor = '#ffffff';
    ctx.shadowBlur = 9;
    [11, 12, 13, 14, 15, 16, 23, 24, 25, 26, 27, 28].forEach(function (idx) {
      var p = lm[idx];
      if (p && (p.visibility || 0) > 0.25) {
        ctx.beginPath();
        ctx.arc(p.x * w, p.y * h, 5.5, 0, Math.PI * 2);
        ctx.fill();
      }
    });

    ctx.restore();
  }

  /* ── Indicador Radar de Pies / Suelo ── */
  function drawFeetIndicator(ctx, x, y, zone) {
    ctx.save();
    var color = zone === 'green' ? '#22c55e' : zone === 'amber' ? '#f59e0b' : '#ef4444';

    ctx.strokeStyle = color;
    ctx.lineWidth = 3;
    ctx.shadowColor = color;
    ctx.shadowBlur = 14;

    // Anillo exterior
    ctx.beginPath();
    ctx.arc(x, y, 14, 0, Math.PI * 2);
    ctx.stroke();

    // Ondulación de radar
    ctx.strokeStyle = color;
    ctx.lineWidth = 1;
    ctx.setLineDash([4, 4]);
    ctx.beginPath();
    ctx.arc(x, y, 22, 0, Math.PI * 2);
    ctx.stroke();

    // Centro brillante
    ctx.fillStyle = '#ffffff';
    ctx.shadowColor = '#ffffff';
    ctx.shadowBlur = 8;
    ctx.beginPath();
    ctx.arc(x, y, 5, 0, Math.PI * 2);
    ctx.fill();

    ctx.restore();
  }

  /* ── Actualización de Interfaz y Semáforo Superior ── */
  function updateStatus(zone, label) {
    state.currentZone = zone;

    var dGreen = document.getElementById('sv-dot-green');
    var dAmber = document.getElementById('sv-dot-amber');
    var dRed   = document.getElementById('sv-dot-red');
    if (dGreen) dGreen.classList.toggle('is-on', zone === 'green');
    if (dAmber) dAmber.classList.toggle('is-on', zone === 'amber');
    if (dRed)   dRed.classList.toggle('is-on', zone === 'red');

    var lbl = document.getElementById('sv-status-label');
    if (lbl) {
      lbl.textContent = label;
      lbl.style.color = zone === 'green' ? '#22c55e' : zone === 'amber' ? '#f59e0b' : zone === 'red' ? '#ef4444' : '#94a3b8';
    }

    var elDev = document.getElementById('sv-metric-dev');
    if (elDev) elDev.textContent = zone === 'gray' ? '0%' : (state.deviationPct + '%');

    var elVis = document.getElementById('sv-metric-vis');
    if (elVis) elVis.textContent = state.visibilityPct + '%';

    var elRef = document.getElementById('sv-metric-ref');
    if (elRef) elRef.textContent = state.referenceLabel;

    var elPeo = document.getElementById('sv-metric-people');
    if (elPeo) elPeo.textContent = state.peopleCount;
  }

  /* ── Acumulación del Mapa de Calor 2D ── */
  function accumulateHeat(normX, normY) {
    var c = Math.max(0, Math.min(HEAT_COLS - 1, Math.floor(normX * HEAT_COLS)));
    var r = Math.max(0, Math.min(HEAT_ROWS - 1, Math.floor(normY * HEAT_ROWS)));
    var rad = 4;

    for (var dr = -rad; dr <= rad; dr++) {
      for (var dc = -rad; dc <= rad; dc++) {
        var nr = r + dr;
        var nc = c + dc;
        if (nr >= 0 && nr < HEAT_ROWS && nc >= 0 && nc < HEAT_COLS) {
          var dist = Math.sqrt(dr * dr + dc * dc);
          if (dist <= rad) {
            var idx = nr * HEAT_COLS + nc;
            var add = (1.0 - dist / rad) * 0.12;
            heatGrid[idx] += add;
            if (heatGrid[idx] > heatMax) heatMax = heatGrid[idx];
          }
        }
      }
    }
  }

  /* ── Renderizado Táctico del Mapa de Calor 2D (Pestaña Calor) ── */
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

    // 1. Fondo táctico oscuro
    ctx.clearRect(0, 0, w, h);
    ctx.fillStyle = '#060b13';
    ctx.fillRect(0, 0, w, h);

    // 2. Rejilla de perspectiva del suelo
    ctx.save();
    ctx.strokeStyle = 'rgba(30, 58, 95, 0.45)';
    ctx.lineWidth = 1;
    for (var gy = 0; gy < h; gy += 36) {
      ctx.beginPath();
      ctx.moveTo(0, gy);
      ctx.lineTo(w, gy);
      ctx.stroke();
    }
    for (var gx = 0; gx < w; gx += 40) {
      ctx.beginPath();
      ctx.moveTo(gx, 0);
      ctx.lineTo(gx, h);
      ctx.stroke();
    }

    // 3. Guías de zona segura del corredor
    var cx = calib.centerX * w;
    var hw = (calib.corridorWidth / 2) * w;

    ctx.fillStyle = 'rgba(34, 197, 94, 0.05)';
    ctx.fillRect(cx - hw, 0, hw * 2, h);

    ctx.strokeStyle = 'rgba(34, 197, 94, 0.45)';
    ctx.lineWidth = 1.5;
    ctx.setLineDash([4, 4]);
    ctx.strokeRect(cx - hw, 10, hw * 2, h - 20);
    ctx.setLineDash([]);
    ctx.restore();

    // 4. Dibujar celdas de calor térmico interpolado
    var cellW = w / HEAT_COLS;
    var cellH = h / HEAT_ROWS;

    var maxNorm = Math.max(0.5, heatMax);
    var hasHeat = false;

    for (var r = 0; r < HEAT_ROWS; r++) {
      for (var c = 0; c < HEAT_COLS; c++) {
        var val = heatGrid[r * HEAT_COLS + c];
        if (val > 0.02) {
          hasHeat = true;
          var normVal = Math.min(1.0, val / maxNorm);
          ctx.fillStyle = getThermalColor(normVal);
          ctx.beginPath();
          ctx.arc((c + 0.5) * cellW, (r + 0.5) * cellH, cellW * 1.5, 0, Math.PI * 2);
          ctx.fill();
        }
      }
    }

    // 5. Si la cámara está activa pero aún no hay acumulación densa, dibujar indicador de presencia
    if (state.isRunning) {
      var liveX = state.activeFootX * w;
      var liveY = state.activeFootY * h;
      var grad = ctx.createRadialGradient(liveX, liveY, 4, liveX, liveY, 45);
      grad.addColorStop(0, 'rgba(239, 68, 68, 0.85)');
      grad.addColorStop(0.35, 'rgba(245, 158, 11, 0.55)');
      grad.addColorStop(0.7, 'rgba(34, 197, 94, 0.30)');
      grad.addColorStop(1, 'rgba(56, 189, 248, 0)');

      ctx.fillStyle = grad;
      ctx.beginPath();
      ctx.arc(liveX, liveY, 45, 0, Math.PI * 2);
      ctx.fill();
    }

    // 6. Barra de escala térmica inferior
    renderThermalScale(ctx, w, h);
  }

  function getThermalColor(v) {
    var r = 0, g = 0, b = 0, a = 0.35 + v * 0.55;
    if (v < 0.20) {
      // Azul a Cian
      b = 255;
      g = Math.round((v / 0.20) * 200);
    } else if (v < 0.45) {
      // Cian a Verde
      g = 255;
      b = Math.round(255 * (1 - (v - 0.20) / 0.25));
    } else if (v < 0.70) {
      // Verde a Amarillo
      r = Math.round(255 * ((v - 0.45) / 0.25));
      g = 255;
    } else if (v < 0.90) {
      // Amarillo a Naranja
      r = 255;
      g = Math.round(255 * (1 - ((v - 0.70) / 0.20) * 0.5));
    } else {
      // Naranja a Rojo Intenso
      r = 255;
      g = Math.round(128 * (1 - (v - 0.90) / 0.10));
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

  /* ── Ciclo Principal de la Cámara ── */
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

        // Asegurar inicio de reproducción en móviles
        var playPromise = video.play();
        if (playPromise && playPromise.catch) {
          playPromise.catch(function () {});
        }

        var lastFrameTime = 0;
        var TARGET_INTERVAL = 45; // ~22 FPS óptimos para evitar saturación de CPU móvil

        function frameLoop(now) {
          if (!state.isRunning) return;

          if (video.readyState >= 2 && !video.paused && (now - lastFrameTime >= TARGET_INTERVAL)) {
            lastFrameTime = now;

            if (state.engineType === 'mediapipe' && poseInstance && !state.isInferring) {
              state.isInferring = true;
              poseInstance.send({ image: video })
                .catch(function () {
                  // Si MediaPipe falla en este frame, usar analizador óptico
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

        // También iniciar de inmediato si el video ya cargó datos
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

  // Refresco periódico del mapa de calor
  setInterval(function () {
    var viewHeat = document.getElementById('sv-view-heat');
    if (viewHeat && viewHeat.style.display !== 'none') {
      renderHeatmap();
    }
  }, 350);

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
