/*
 * VíaSegura Smart Vision — Motor Independiente (UI Dark / Innovación)
 * ------------------------------------------------------------------
 * Renderizado de HUD Cyberpunk:
 *   - Rejilla azulada de fondo con perspectiva
 *   - Corredor verde / delimitación de carril vertical
 *   - Detección de esqueleto MediaPipe con centro en pies
 *   - Indicador circular en el suelo
 *   - Semáforo superior: [🟢 🟡 🔴] + "DENTRO DEL RANGO" / "DESVIADO" / "FUERA DE RANGO"
 *   - Métricas: Desviación (%), Visibilidad pose (%), Referencia (Pies / suelo), Personas (1)
 */
(function (global) {
  'use strict';

  var STORAGE_CALIB_KEY = 'vs_sv_cyber_calib';

  var calib = {
    centerX: 0.50,
    corridorWidth: 0.30,
    warningMargin: 0.10,
    minConfidence: 0.50
  };

  try {
    var saved = JSON.parse(localStorage.getItem(STORAGE_CALIB_KEY) || '{}');
    calib = Object.assign(calib, saved);
  } catch (e) {}

  var state = {
    isRunning: false,
    stream: null,
    poseModel: null,
    currentZone: 'gray', // 'gray' | 'green' | 'amber' | 'red'
    deviationPct: 0,
    visibilityPct: 0,
    peopleCount: 0,
    referenceLabel: 'Pies / suelo',
    lastDetectionTs: 0
  };

  // Buffer de mapa de calor 2D
  var HEAT_COLS = 60;
  var HEAT_ROWS = 40;
  var heatGrid = new Float32Array(HEAT_COLS * HEAT_ROWS);

  function saveCalib() {
    try { localStorage.setItem(STORAGE_CALIB_KEY, JSON.stringify(calib)); } catch (e) {}
  }

  function initPose() {
    if (state.poseModel) return Promise.resolve(state.poseModel);
    if (typeof global.Pose === 'undefined') {
      return Promise.reject(new Error('MediaPipe Pose library no cargada'));
    }

    state.poseModel = new global.Pose({
      locateFile: function (file) {
        return 'https://cdn.jsdelivr.net/npm/@mediapipe/pose/' + file;
      }
    });

    state.poseModel.setOptions({
      modelComplexity: 1,
      smoothLandmarks: true,
      enableSegmentation: false,
      minDetectionConfidence: calib.minConfidence,
      minTrackingConfidence: 0.5
    });

    state.poseModel.onResults(onPoseResults);
    return Promise.resolve(state.poseModel);
  }

  function onPoseResults(results) {
    var canvas = document.getElementById('sv-scanner-canvas');
    var video = document.getElementById('sv-scanner-video');
    if (!canvas || !video) return;

    if (canvas.width !== video.videoWidth && video.videoWidth > 0) {
      canvas.width = video.videoWidth;
      canvas.height = video.videoHeight;
    }

    var ctx = canvas.getContext('2d');
    var w = canvas.width || 640;
    var h = canvas.height || 480;

    ctx.clearRect(0, 0, w, h);

    // 1. Dibujar Rejilla Cyberpunk de Escaneo y Zona 01
    drawCyberpunkGrid(ctx, w, h);

    if (!results.poseLandmarks || results.poseLandmarks.length === 0) {
      if (Date.now() - state.lastDetectionTs > 1500) {
        state.peopleCount = 0;
        state.visibilityPct = 0;
        state.deviationPct = 0;
        updateStatus('gray', 'PERSONA NO DETECTADA');
      }
      return;
    }

    state.lastDetectionTs = Date.now();
    state.peopleCount = 1;
    var lm = results.poseLandmarks;

    // Calcular visibilidad promedio
    var visSum = 0;
    var visCount = 0;
    for (var i = 0; i < lm.length; i++) {
      if (lm[i] && typeof lm[i].visibility === 'number') {
        visSum += lm[i].visibility;
        visCount++;
      }
    }
    state.visibilityPct = visCount > 0 ? Math.round((visSum / visCount) * 100) : 90;

    // 2. Localización basada en los PIES / SUELO
    var footX = 0.5;
    var footY = 0.9;
    var count = 0;
    if (lm[27] && lm[27].visibility > 0.3) { footX += lm[27].x; footY += lm[27].y; count++; }
    if (lm[28] && lm[28].visibility > 0.3) { footX += lm[28].x; footY += lm[28].y; count++; }

    if (count > 0) {
      footX = footX / (count + 1);
      footY = footY / (count + 1);
    } else if (lm[23] && lm[24]) {
      footX = (lm[23].x + lm[24].x) / 2;
      footY = (lm[23].y + lm[24].y) / 2;
    }

    // 3. Evaluar Desviación del Eje Central
    var offset = footX - calib.centerX;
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

    // 4. Acumular mapa de calor
    accumulateHeat(footX, footY);

    // 5. Dibujar esqueleto brillante, líneas del cuerpo y círculo en el piso
    drawCyberpunkSkeleton(ctx, lm, w, h);
    drawFeetIndicator(ctx, footX * w, footY * h, zone);
  }

  /* ── Dibujo de la Rejilla y Corredor tipo Maqueta ── */
  function drawCyberpunkGrid(ctx, w, h) {
    ctx.save();
    // Cuadrícula azul sutil
    ctx.strokeStyle = 'rgba(30, 58, 95, 0.35)';
    ctx.lineWidth = 1;

    var step = 32;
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

    // Corredor central delimitado
    var cx = calib.centerX * w;
    var hw = (calib.corridorWidth / 2) * w;

    // Área segura del carril (verde translúcido)
    ctx.fillStyle = 'rgba(34, 197, 94, 0.08)';
    ctx.fillRect(cx - hw, 0, hw * 2, h);

    // Líneas laterales verdes
    ctx.strokeStyle = '#22c55e';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(cx - hw, 0);
    ctx.lineTo(cx - hw, h);
    ctx.moveTo(cx + hw, 0);
    ctx.lineTo(cx + hw, h);
    ctx.stroke();

    // Línea central de referencia punteada
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.7)';
    ctx.lineWidth = 2;
    ctx.setLineDash([8, 8]);
    ctx.beginPath();
    ctx.moveTo(cx, 0);
    ctx.lineTo(cx, h);
    ctx.stroke();

    // Marco exterior punteado de delimitación
    ctx.strokeStyle = 'rgba(74, 222, 128, 0.45)';
    ctx.setLineDash([5, 5]);
    ctx.strokeRect(cx - hw - 10, h * 0.15, hw * 2 + 20, h * 0.75);

    ctx.restore();
  }

  /* ── Dibujo del Esqueleto Estilizado con nodos brillantes ── */
  function drawCyberpunkSkeleton(ctx, lm, w, h) {
    ctx.save();

    // Silueta / Conexiones principales en verde brillante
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
    ctx.shadowBlur = 10;

    connections.forEach(function (pair) {
      var p1 = lm[pair[0]];
      var p2 = lm[pair[1]];
      if (p1 && p2 && p1.visibility > 0.3 && p2.visibility > 0.3) {
        ctx.beginPath();
        ctx.moveTo(p1.x * w, p1.y * h);
        ctx.lineTo(p2.x * w, p2.y * h);
        ctx.stroke();
      }
    });

    // Cabeza estilizada (círculo)
    if (lm[0] && lm[0].visibility > 0.3) {
      ctx.fillStyle = 'rgba(56, 189, 248, 0.35)';
      ctx.strokeStyle = '#38bdf8';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(lm[0].x * w, lm[0].y * h - 10, 24, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    }

    // Nodos articulares blancos brillantes
    ctx.fillStyle = '#ffffff';
    ctx.shadowColor = '#ffffff';
    ctx.shadowBlur = 8;
    [11, 12, 13, 14, 15, 16, 23, 24, 25, 26, 27, 28].forEach(function (idx) {
      var p = lm[idx];
      if (p && p.visibility > 0.3) {
        ctx.beginPath();
        ctx.arc(p.x * w, p.y * h, 5, 0, Math.PI * 2);
        ctx.fill();
      }
    });

    ctx.restore();
  }

  /* ── Círculo indicador en los pies / suelo ── */
  function drawFeetIndicator(ctx, x, y, zone) {
    ctx.save();
    var color = zone === 'green' ? '#22c55e' : zone === 'amber' ? '#f59e0b' : '#ef4444';
    ctx.strokeStyle = color;
    ctx.lineWidth = 3;
    ctx.shadowColor = color;
    ctx.shadowBlur = 14;

    ctx.beginPath();
    ctx.arc(x, y, 12, 0, Math.PI * 2);
    ctx.stroke();

    ctx.fillStyle = 'rgba(255, 255, 255, 0.9)';
    ctx.beginPath();
    ctx.arc(x, y, 4, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }

  function updateStatus(zone, label) {
    state.currentZone = zone;

    // Actualizar puntos del semáforo [🟢 🟡 🔴]
    var dGreen = document.getElementById('sv-dot-green');
    var dAmber = document.getElementById('sv-dot-amber');
    var dRed   = document.getElementById('sv-dot-red');
    if (dGreen) dGreen.classList.toggle('is-on', zone === 'green');
    if (dAmber) dAmber.classList.toggle('is-on', zone === 'amber');
    if (dRed)   dRed.classList.toggle('is-on', zone === 'red');

    // Texto de estado
    var lbl = document.getElementById('sv-status-label');
    if (lbl) {
      lbl.textContent = label;
      lbl.style.color = zone === 'green' ? '#22c55e' : zone === 'amber' ? '#f59e0b' : zone === 'red' ? '#ef4444' : '#94a3b8';
    }

    // Actualizar 4 tarjetas de métricas
    var elDev = document.getElementById('sv-metric-dev');
    if (elDev) elDev.textContent = zone === 'gray' ? '0%' : (state.deviationPct + '%');

    var elVis = document.getElementById('sv-metric-vis');
    if (elVis) elVis.textContent = state.visibilityPct + '%';

    var elRef = document.getElementById('sv-metric-ref');
    if (elRef) elRef.textContent = state.referenceLabel;

    var elPeo = document.getElementById('sv-metric-people');
    if (elPeo) elPeo.textContent = state.peopleCount;
  }

  /* ── Acumulación y render del mapa de calor ── */
  function accumulateHeat(normX, normY) {
    var c = Math.max(0, Math.min(HEAT_COLS - 1, Math.floor(normX * HEAT_COLS)));
    var r = Math.max(0, Math.min(HEAT_ROWS - 1, Math.floor(normY * HEAT_ROWS)));
    var rad = 3;
    for (var dr = -rad; dr <= rad; dr++) {
      for (var dc = -rad; dc <= rad; dc++) {
        var nr = r + dr;
        var nc = c + dc;
        if (nr >= 0 && nr < HEAT_ROWS && nc >= 0 && nc < HEAT_COLS) {
          var dist = Math.sqrt(dr * dr + dc * dc);
          if (dist <= rad) {
            var idx = nr * HEAT_COLS + nc;
            heatGrid[idx] = Math.min(1.0, heatGrid[idx] + (1 - dist / rad) * 0.15);
          }
        }
      }
    }
  }

  function renderHeatmap() {
    var canvas = document.getElementById('sv-heat-canvas');
    if (!canvas) return;
    var ctx = canvas.getContext('2d');
    var w = canvas.width || 480;
    var h = canvas.height || 360;

    ctx.clearRect(0, 0, w, h);
    ctx.fillStyle = '#060b13';
    ctx.fillRect(0, 0, w, h);

    var cellW = w / HEAT_COLS;
    var cellH = h / HEAT_ROWS;

    for (var r = 0; r < HEAT_ROWS; r++) {
      for (var c = 0; c < HEAT_COLS; c++) {
        var val = heatGrid[r * HEAT_COLS + c];
        if (val > 0.03) {
          ctx.fillStyle = getHeatColor(val);
          ctx.fillRect(c * cellW, r * cellH, cellW + 1, cellH + 1);
        }
      }
    }
  }

  function getHeatColor(val) {
    var v = Math.max(0, Math.min(1, val));
    var r = 0, g = 0, b = 0;
    if (v < 0.25) { b = 255; g = Math.round(v * 4 * 255); }
    else if (v < 0.5) { g = 255; b = Math.round((1 - (v - 0.25) * 4) * 255); }
    else if (v < 0.75) { g = 255; r = Math.round((v - 0.5) * 4 * 255); }
    else { r = 255; g = Math.round((1 - (v - 0.75) * 4) * 255); }
    return 'rgba(' + r + ',' + g + ',' + b + ',' + (0.4 + v * 0.55) + ')';
  }

  /* ── Control de Cámara ── */
  function startCamera() {
    var video = document.getElementById('sv-scanner-video');
    var promptEl = document.getElementById('sv-scanner-prompt');
    if (!video) return Promise.reject(new Error('Elemento de video no encontrado'));

    return initPose().then(function (pose) {
      return navigator.mediaDevices.getUserMedia({
        video: { width: { ideal: 1280 }, height: { ideal: 720 }, facingMode: 'user' },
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

        function loop() {
          if (!state.isRunning) return;
          if (video.readyState >= 2) {
            pose.send({ image: video }).catch(function () {});
          }
          requestAnimationFrame(loop);
        }
        video.onloadeddata = function () { loop(); };
        setInterval(renderHeatmap, 800);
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
    calib.centerX = 0.50;
    saveCalib();
    var btn = document.getElementById('sv-btn-calib');
    if (btn) {
      var orig = btn.textContent;
      btn.textContent = '✓ Zona calibrada';
      setTimeout(function () { btn.textContent = orig; }, 1500);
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

    if (tab === 'heat') setTimeout(renderHeatmap, 50);
  }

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
      slWidth.value = calib.corridorWidth * 100;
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
  });

  global.ViaSeguraSmartVisionEngine = {
    startCamera: startCamera,
    stopCamera: stopCamera,
    toggleCamera: toggleCamera,
    calibrateZone: calibrateZone,
    switchTab: switchTab
  };
})(window);
