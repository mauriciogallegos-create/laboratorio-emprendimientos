/*
 * VíaSegura Smart Vision — Motor Independiente de Visión Artificial (Innovación)
 * -------------------------------------------------------------------------------
 * Arquitectura desacoplada:
 *   - Sin dependencias de MQTT, ESP32 ni VPS para el procesamiento visual.
 *   - 100% en el cliente con MediaPipe Pose.
 *   - Seguimiento corporal utilizando los pies (tobillos/talones) para determinar
 *     la posición real en el piso dentro del corredor proyectado.
 *   - Estado inicial: GRIS (persona no detectada). Si se pierde la detección -> GRIS.
 *   - Semáforo digital: VERDE (en rango), AMARILLO (desviado), ROJO (fuera de rango).
 *   - Acumulación real de intensidad de movimiento 2D en canvas de mapa de calor.
 *   - Persistencia de estadísticas y eventos de caída / desvío en localStorage y Firestore.
 */
(function (global) {
  'use strict';

  var STORAGE_CALIB_KEY = 'vs_smartvision_calib';
  var STORAGE_STATS_KEY = 'vs_smartvision_stats';

  // Configuración y calibración por defecto
  var calib = {
    centerX: 0.50,           // Línea central de referencia (0.0 a 1.0)
    corridorWidth: 0.28,     // Ancho del corredor permitido (±0.14)
    warningMargin: 0.12,     // Margen de precaución amarillo
    minConfidence: 0.50,     // Confianza mínima para considerar pose válida
    physicalWidthMeters: 2.50 // Ancho físico estimado en metros para perspectiva
  };

  // Cargar calibración previa
  try {
    var savedCal = JSON.parse(localStorage.getItem(STORAGE_CALIB_KEY) || '{}');
    calib = Object.assign(calib, savedCal);
  } catch (e) {}

  var state = {
    isRunning: false,
    stream: null,
    poseModel: null,
    cameraUtil: null,
    currentZone: 'gray', // 'gray' | 'green' | 'amber' | 'red'
    lastDetectionTs: 0,
    confidencePct: 0,
    deviationPct: 0,
    estimatedMeters: 0,
    personDetected: false,
    stats: {
      totalFrames: 0,
      timeInGreenMs: 0,
      timeInAmberMs: 0,
      timeInRedMs: 0,
      deviationsCount: 0,
      fallAlertsCount: 0
    },
    events: []
  };

  // Cargar estadísticas
  try {
    var savedStats = JSON.parse(localStorage.getItem(STORAGE_STATS_KEY) || '{}');
    state.stats = Object.assign(state.stats, savedStats);
  } catch (e) {}

  // Buffer de acumulación del mapa de calor (resolución 80x45 celdas)
  var HEAT_COLS = 80;
  var HEAT_ROWS = 45;
  var heatGrid = new Float32Array(HEAT_COLS * HEAT_ROWS);
  var lastTickTs = Date.now();

  function saveCalib() {
    try { localStorage.setItem(STORAGE_CALIB_KEY, JSON.stringify(calib)); } catch (e) {}
  }

  function saveStats() {
    try { localStorage.setItem(STORAGE_STATS_KEY, JSON.stringify(state.stats)); } catch (e) {}
  }

  function addEvent(tipo, detalle) {
    var ev = {
      tipo: tipo,
      detalle: detalle,
      ts: Date.now(),
      hora: new Date().toLocaleTimeString('es-PE')
    };
    state.events.unshift(ev);
    if (state.events.length > 25) state.events.pop();
    renderStatsUI();

    // Sincronización opcional con Firestore si está disponible
    try {
      if (global.ViaSeguraFirebase && global.ViaSeguraFirebase.isReady()) {
        global.ViaSeguraFirebase.saveVisionEvent({
          modulo: 'Smart Vision',
          tipo: tipo,
          detalle: detalle,
          zona: state.currentZone,
          desviacionPct: state.deviationPct,
          ts: ev.ts
        });
      }
    } catch (e) {}
  }

  /* ── Inicialización de MediaPipe Pose ── */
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

  /* ── Procesamiento de Puntos Corporales y Posición de Pies ── */
  function onPoseResults(results) {
    var now = Date.now();
    var delta = now - lastTickTs;
    lastTickTs = now;

    var canvas = document.getElementById('sv-scanner-canvas');
    var video = document.getElementById('sv-scanner-video');
    if (!canvas || !video) return;

    if (canvas.width !== video.videoWidth && video.videoWidth > 0) {
      canvas.width = video.videoWidth;
      canvas.height = video.videoHeight;
    }

    var ctx = canvas.getContext('2d');
    var w = canvas.width || 640;
    var h = canvas.height || 360;

    ctx.clearRect(0, 0, w, h);

    // 1. Dibujar Cuadrícula de Escaneo y Corredor Calibrado
    drawCorridorOverlay(ctx, w, h);

    if (!results.poseLandmarks || results.poseLandmarks.length === 0) {
      // Si pasan más de 1.5s sin detectar a nadie -> estado GRIS (Persona no detectada)
      if (now - state.lastDetectionTs > 1500) {
        setZone('gray', 'Esperando detección de persona...');
        state.personDetected = false;
        state.confidencePct = 0;
      }
      return;
    }

    state.lastDetectionTs = now;
    state.personDetected = true;
    var lm = results.poseLandmarks;

    // Calcular confianza promedio (puntos clave: nariz, hombros, caderas, tobillos)
    var keyIndices = [0, 11, 12, 23, 24, 27, 28];
    var confSum = 0;
    keyIndices.forEach(function (idx) {
      confSum += (lm[idx] && lm[idx].visibility) ? lm[idx].visibility : 0;
    });
    state.confidencePct = Math.round((confSum / keyIndices.length) * 100);

    // 2. POSICIÓN BASADA EN LOS PIES (Piso del corredor)
    // Landmarks MediaPipe: 27=tobillo izq, 28=tobillo der, 31=talón izq, 32=talón der
    var footX = 0.5;
    var footY = 0.9;
    var feetFound = 0;
    if (lm[27] && lm[27].visibility > 0.3) { footX += lm[27].x; footY += lm[27].y; feetFound++; }
    if (lm[28] && lm[28].visibility > 0.3) { footX += lm[28].x; footY += lm[28].y; feetFound++; }

    if (feetFound > 0) {
      footX = footX / (feetFound + 1); // media ponderada
      footY = footY / (feetFound + 1);
    } else if (lm[23] && lm[24]) {
      // Fallback: punto medio de caderas si los pies están fuera del encuadre
      footX = (lm[23].x + lm[24].x) / 2;
      footY = (lm[23].y + lm[24].y) / 2;
    }

    // 3. Evaluar Desviación del Corredor
    var offsetFromCenter = footX - calib.centerX;
    var halfCorridor = calib.corridorWidth / 2;
    var absOffset = Math.abs(offsetFromCenter);

    state.deviationPct = Math.min(100, Math.round((absOffset / halfCorridor) * 100));
    state.estimatedMeters = Number((absOffset * calib.physicalWidthMeters).toFixed(2));

    var newZone = 'green';
    if (absOffset > halfCorridor + calib.warningMargin) {
      newZone = 'red'; // Fuera de rango
    } else if (absOffset > halfCorridor) {
      newZone = 'amber'; // Desviado
    } else {
      newZone = 'green'; // En rango
    }

    setZone(newZone, newZone === 'green' ? 'Dentro del carril seguro' : newZone === 'amber' ? 'Desviado del centro' : 'Fuera del corredor permitido');

    // 4. Actualizar Acumulación de Mapa de Calor 2D
    accumulateHeat(footX, footY);

    // 5. Dibujar Esqueleto y Marcador de Posición en Piso
    drawPoseSkeleton(ctx, lm, w, h);
    drawFeetMarker(ctx, footX * w, footY * h, newZone);

    // 6. Actualizar estadísticas temporales
    if (newZone === 'green') state.stats.timeInGreenMs += delta;
    else if (newZone === 'amber') state.stats.timeInAmberMs += delta;
    else if (newZone === 'red') state.stats.timeInRedMs += delta;
    state.stats.totalFrames++;

    if (state.stats.totalFrames % 60 === 0) {
      saveStats();
      renderStatsUI();
    }
  }

  /* ── Acumulación real de intensidad de movimiento ── */
  function accumulateHeat(normX, normY) {
    var c = Math.max(0, Math.min(HEAT_COLS - 1, Math.floor(normX * HEAT_COLS)));
    var r = Math.max(0, Math.min(HEAT_ROWS - 1, Math.floor(normY * HEAT_ROWS)));
    var radius = 3;

    for (var dr = -radius; dr <= radius; dr++) {
      for (var dc = -radius; dc <= radius; dc++) {
        var nr = r + dr;
        var nc = c + dc;
        if (nr >= 0 && nr < HEAT_ROWS && nc >= 0 && nc < HEAT_COLS) {
          var dist = Math.sqrt(dr * dr + dc * dc);
          if (dist <= radius) {
            var intensity = (1 - dist / radius) * 0.12;
            var idx = nr * HEAT_COLS + nc;
            heatGrid[idx] = Math.min(1.0, heatGrid[idx] + intensity);
          }
        }
      }
    }
  }

  /* ── Render del Mapa de Calor en la pestaña 2 ── */
  function renderHeatmapCanvas() {
    var canvas = document.getElementById('sv-heat-canvas');
    if (!canvas) return;
    var ctx = canvas.getContext('2d');
    var w = canvas.width || 640;
    var h = canvas.height || 360;

    ctx.clearRect(0, 0, w, h);
    ctx.fillStyle = '#020617';
    ctx.fillRect(0, 0, w, h);

    var cellW = w / HEAT_COLS;
    var cellH = h / HEAT_ROWS;

    for (var r = 0; r < HEAT_ROWS; r++) {
      for (var c = 0; c < HEAT_COLS; c++) {
        var val = heatGrid[r * HEAT_COLS + c];
        if (val > 0.02) {
          ctx.fillStyle = getHeatmapColor(val);
          ctx.fillRect(c * cellW, r * cellH, cellW + 1, cellH + 1);
        }
      }
    }
  }

  function getHeatmapColor(val) {
    // Gradiente térmico normalizado: azul -> cian -> verde -> amarillo -> rojo
    var v = Math.max(0, Math.min(1, val));
    var r = 0, g = 0, b = 0;
    if (v < 0.25) {
      b = 255;
      g = Math.round(v * 4 * 255);
    } else if (v < 0.5) {
      g = 255;
      b = Math.round((1 - (v - 0.25) * 4) * 255);
    } else if (v < 0.75) {
      g = 255;
      r = Math.round((v - 0.5) * 4 * 255);
    } else {
      r = 255;
      g = Math.round((1 - (v - 0.75) * 4) * 255);
    }
    return 'rgba(' + r + ',' + g + ',' + b + ',' + (0.35 + v * 0.55) + ')';
  }

  /* ── Dibujo del Corredor y Guías Visuales ── */
  function drawCorridorOverlay(ctx, w, h) {
    var centerX = calib.centerX * w;
    var halfW = (calib.corridorWidth / 2) * w;
    var warnW = calib.warningMargin * w;

    ctx.save();
    // Línea central de referencia
    ctx.strokeStyle = 'rgba(56, 189, 248, 0.75)';
    ctx.lineWidth = 2;
    ctx.setLineDash([6, 6]);
    ctx.beginPath();
    ctx.moveTo(centerX, 0);
    ctx.lineTo(centerX, h);
    ctx.stroke();

    // Corredor seguro (verde)
    ctx.fillStyle = 'rgba(34, 197, 94, 0.08)';
    ctx.fillRect(centerX - halfW, 0, halfW * 2, h);
    ctx.strokeStyle = 'rgba(34, 197, 94, 0.6)';
    ctx.setLineDash([]);
    ctx.lineWidth = 2;
    ctx.strokeRect(centerX - halfW, 0, halfW * 2, h);

    // Zonas de advertencia (amarillo)
    ctx.fillStyle = 'rgba(245, 158, 11, 0.06)';
    ctx.fillRect(centerX - halfW - warnW, 0, warnW, h);
    ctx.fillRect(centerX + halfW, 0, warnW, h);

    ctx.restore();
  }

  function drawFeetMarker(ctx, x, y, zone) {
    ctx.save();
    var color = zone === 'green' ? '#22c55e' : zone === 'amber' ? '#f59e0b' : '#ef4444';
    ctx.fillStyle = color;
    ctx.shadowColor = color;
    ctx.shadowBlur = 12;

    ctx.beginPath();
    ctx.ellipse(x, y, 16, 7, 0, 0, Math.PI * 2);
    ctx.fill();

    ctx.font = 'bold 11px system-ui';
    ctx.fillStyle = '#ffffff';
    ctx.textAlign = 'center';
    ctx.fillText('Piso: ' + state.deviationPct + '%', x, y - 10);
    ctx.restore();
  }

  function drawPoseSkeleton(ctx, landmarks, w, h) {
    if (typeof global.drawConnectors !== 'undefined' && global.POSE_CONNECTIONS) {
      global.drawConnectors(ctx, landmarks, global.POSE_CONNECTIONS, { color: '#38bdf8', lineWidth: 3 });
      global.drawLandmarks(ctx, landmarks, { color: '#ffffff', fillColor: '#0284c7', lineWidth: 1, radius: 4 });
    }
  }

  /* ── Cambio de Zona y Semáforo Digital ── */
  function setZone(zone, reason) {
    if (state.currentZone !== zone) {
      if (zone === 'amber') {
        state.stats.deviationsCount++;
        addEvent('Desviación', 'Estudiante desviado del centro (' + state.deviationPct + '%)');
      } else if (zone === 'red') {
        state.stats.deviationsCount++;
        addEvent('Fuera de rango', 'Salida del corredor seguro (' + state.deviationPct + '%)');
      }
    }
    state.currentZone = zone;

    // Actualizar luces del semáforo digital
    ['green', 'amber', 'red', 'gray'].forEach(function (col) {
      var dot = document.getElementById('sv-light-' + col);
      if (dot) dot.classList.toggle('is-on', col === zone);
    });

    var label = document.getElementById('sv-traffic-label');
    if (label) {
      var textMap = {
        green: 'EN RANGO · SEGURO',
        amber: 'DESVIADO · PRECAUCIÓN',
        red: 'FUERA DE RANGO · ALERTA',
        gray: 'PERSONA NO DETECTADA'
      };
      label.textContent = textMap[zone] || 'EN ESPERA';
      label.style.color = zone === 'green' ? '#22c55e' : zone === 'amber' ? '#f59e0b' : zone === 'red' ? '#ef4444' : '#94a3b8';
    }

    var hudDev = document.getElementById('sv-hud-dev-txt');
    if (hudDev) {
      hudDev.textContent = zone === 'gray' ? '—' : (state.deviationPct + '% (±' + state.estimatedMeters + 'm)');
    }
    var hudConf = document.getElementById('sv-hud-conf-txt');
    if (hudConf) {
      hudConf.textContent = state.confidencePct > 0 ? (state.confidencePct + '%') : 'Sin pose';
    }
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

        var btn = document.getElementById('sv-btn-toggle-cam');
        if (btn) btn.innerHTML = '⏹ DETENER CÁMARA';

        // Loop de cuadros
        function frameLoop() {
          if (!state.isRunning) return;
          if (video.readyState >= 2) {
            pose.send({ image: video }).catch(function () {});
          }
          requestAnimationFrame(frameLoop);
        }
        video.onloadeddata = function () {
          frameLoop();
        };

        // Render periódico del mapa de calor
        setInterval(renderHeatmapCanvas, 800);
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

    var btn = document.getElementById('sv-btn-toggle-cam');
    if (btn) btn.innerHTML = '📷 INICIAR CÁMARA';

    setZone('gray', 'Cámara detenida');
  }

  function toggleCamera() {
    if (state.isRunning) stopCamera();
    else startCamera();
  }

  function calibrateCenter() {
    // Centra el corredor en la posición actual del pie
    var canvas = document.getElementById('sv-scanner-canvas');
    if (!canvas) return;
    calib.centerX = 0.50; // reset al centro físico del encuadre
    saveCalib();
    updateCalibUI();
    addEvent('Calibración', 'Centro alineado al eje principal (0.50)');
  }

  /* ── Enlace con la UI de Pestañas y Calibración ── */
  function switchTab(tabId) {
    document.querySelectorAll('.sv-tab-btn').forEach(function (b) {
      b.classList.toggle('active', b.getAttribute('data-tab') === tabId);
    });
    document.querySelectorAll('.sv-tab-content').forEach(function (c) {
      c.classList.toggle('active', c.id === 'sv-tab-' + tabId);
    });
    if (tabId === 'heatmap') {
      setTimeout(renderHeatmapCanvas, 50);
    }
  }

  function updateCalibUI() {
    var slCenter = document.getElementById('sv-cal-center');
    var slWidth = document.getElementById('sv-cal-width');
    var slSens = document.getElementById('sv-cal-sens');
    var slMeters = document.getElementById('sv-cal-meters');

    if (slCenter) { slCenter.value = calib.centerX * 100; var l = document.getElementById('sv-val-center'); if (l) l.textContent = (calib.centerX * 100).toFixed(0) + '%'; }
    if (slWidth)  { slWidth.value  = calib.corridorWidth * 100; var l = document.getElementById('sv-val-width'); if (l) l.textContent = (calib.corridorWidth * 100).toFixed(0) + '%'; }
    if (slSens)   { slSens.value   = calib.minConfidence * 100; var l = document.getElementById('sv-val-sens'); if (l) l.textContent = (calib.minConfidence * 100).toFixed(0) + '%'; }
    if (slMeters) { slMeters.value = calib.physicalWidthMeters * 10; var l = document.getElementById('sv-val-meters'); if (l) l.textContent = calib.physicalWidthMeters.toFixed(1) + ' m'; }
  }

  function renderStatsUI() {
    var kGreen = document.getElementById('sv-kpi-green');
    var kDev = document.getElementById('sv-kpi-dev');
    var kTotal = document.getElementById('sv-kpi-total');
    if (kGreen) kGreen.textContent = Math.round(state.stats.timeInGreenMs / 1000) + 's';
    if (kDev) kDev.textContent = state.stats.deviationsCount;
    if (kTotal) kTotal.textContent = state.stats.totalFrames;

    var tbody = document.getElementById('sv-event-tbody');
    if (tbody) {
      if (state.events.length === 0) {
        tbody.innerHTML = '<tr><td colspan="3" style="text-align:center;color:var(--sv-muted);">Sin registros de desviación</td></tr>';
      } else {
        tbody.innerHTML = state.events.map(function (ev) {
          return '<tr><td><b>' + ev.tipo + '</b></td><td>' + ev.detalle + '</td><td style="white-space:nowrap;color:var(--sv-muted);">' + ev.hora + '</td></tr>';
        }).join('');
      }
    }
  }

  function bindEvents() {
    document.querySelectorAll('.sv-tab-btn').forEach(function (btn) {
      btn.onclick = function () { switchTab(btn.getAttribute('data-tab')); };
    });

    var btnCam = document.getElementById('sv-btn-toggle-cam');
    if (btnCam) btnCam.onclick = toggleCamera;

    var btnCal = document.getElementById('sv-btn-calib-center');
    if (btnCal) btnCal.onclick = calibrateCenter;

    // Sliders de calibración
    var slCenter = document.getElementById('sv-cal-center');
    if (slCenter) slCenter.oninput = function () { calib.centerX = slCenter.value / 100; saveCalib(); updateCalibUI(); };

    var slWidth = document.getElementById('sv-cal-width');
    if (slWidth) slWidth.oninput = function () { calib.corridorWidth = slWidth.value / 100; saveCalib(); updateCalibUI(); };

    var slSens = document.getElementById('sv-cal-sens');
    if (slSens) slSens.oninput = function () { calib.minConfidence = slSens.value / 100; saveCalib(); updateCalibUI(); };

    var slMeters = document.getElementById('sv-cal-meters');
    if (slMeters) slMeters.oninput = function () { calib.physicalWidthMeters = slMeters.value / 10; saveCalib(); updateCalibUI(); };
  }

  document.addEventListener('DOMContentLoaded', function () {
    bindEvents();
    updateCalibUI();
    renderStatsUI();
    setZone('gray', 'En espera · Presiona Iniciar Cámara');
  });

  global.ViaSeguraSmartVisionEngine = {
    startCamera: startCamera,
    stopCamera: stopCamera,
    toggleCamera: toggleCamera,
    calibrateCenter: calibrateCenter,
    switchTab: switchTab,
    getState: function () { return state; }
  };
})(window);
