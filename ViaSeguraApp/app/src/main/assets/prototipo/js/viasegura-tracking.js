/**
 * viasegura-tracking.js — VíaSegura Smart Tracking & Motor de Anomalías 2.0
 *
 * Funcionalidades:
 *  - Ruta planificada FIJA entre domicilio e institución (Ida / Retorno).
 *    Nunca reconstruye la ruta desde la posición actual del estudiante.
 *  - Distancia mínima exacta desde la posición GPS a los SEGMENTOS de la trayectoria.
 *  - Filtros de precisión GPS (descarta o marca gris si accuracy > umbral) y
 *    persistencia temporal para evitar falsas alarmas.
 *  - Cálculo de velocidad, distancia restante, ETA, tiempo transcurrido y pérdida de señal.
 *  - Motor de anomalías: desviación (50m / 150m), parada prolongada (3 min / 8 min),
 *    cambio inesperado de dirección / retorno al origen, velocidad anómala, pérdida GPS.
 *  - Semáforo inteligente de 4 estados: verde, amarillo, rojo, gris.
 *  - Modal interactivo: "Detectamos un cambio inusual en tu recorrido. ¿Estás bien?"
 *  - Sincronización en tiempo real (BroadcastChannel, localStorage, MQTT si está activo).
 */
(function (global) {
  'use strict';

  /* ── Configuración calibrable para pruebas académicas ── */
  var DEFAULT_CONFIG = {
    devNormalMaxM: 50,        // <= 50 m: normal (verde)
    devWarnMaxM: 150,         // 50 - 150 m: advertencia (amarillo)
    devAlertMinM: 150,        // > 150 m: alerta prioritaria (rojo)
    persistenceCount: 2,      // lecturas consecutivas requeridas para escalar desviación
    stopSpeedThresholdMs: 0.4,// < 0.4 m/s (~1.4 km/h) se considera detenido
    stopConfirmSec: 180,      // 3 min detenido -> solicitar confirmación
    stopEscalateSec: 480,     // 8 min sin respuesta -> escalar alerta
    maxGpsAccuracyM: 65,      // precisión > 65 m -> estado desconocido (gris)
    signalLossSec: 30,        // > 30 s sin nueva lectura -> pérdida de señal (gris)
    expectedWalkSpeedMs: 1.35,// ~4.8 km/h para cálculo de ETA
    maxExpectedSpeedMs: 18.0, // > 65 km/h alerta de velocidad inusual (ej. vehículo rápido)
    modalTimeoutSec: 60       // segundos para responder antes de escalar
  };

  /* ── Formateo de hora en zona horaria America/Lima ── */
  function formatLimaTime(ts) {
    try {
      return new Intl.DateTimeFormat('es-PE', {
        timeZone: 'America/Lima',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hour12: false
      }).format(new Date(ts || Date.now()));
    } catch (e) {
      return new Date(ts || Date.now()).toLocaleTimeString('es-PE');
    }
  }

  /* ── Utilidades geográficas ── */
  function haversineM(lat1, lng1, lat2, lng2) {
    var R = 6371000;
    var r = Math.PI / 180;
    var dLat = (lat2 - lat1) * r;
    var dLng = (lng2 - lng1) * r;
    var a = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
            Math.cos(lat1 * r) * Math.cos(lat2 * r) *
            Math.sin(dLng / 2) * Math.sin(dLng / 2);
    return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  }

  /**
   * Distancia mínima (en metros) desde el punto P(lat, lng) al segmento AB.
   * Usa proyección equirectangular local (muy precisa para distancias urbanas < 20 km).
   */
  function pointToSegmentDistanceM(pLat, pLng, aLat, aLng, bLat, bLng) {
    var r = Math.PI / 180;
    var cosLat = Math.cos(pLat * r);
    var mPerDegLat = 111132.92;
    var mPerDegLng = 111412.84 * cosLat;

    var ax = (aLng - pLng) * mPerDegLng;
    var ay = (aLat - pLat) * mPerDegLat;
    var bx = (bLng - pLng) * mPerDegLng;
    var by = (bLat - pLat) * mPerDegLat;

    var dx = bx - ax;
    var dy = by - ay;
    var lenSq = dx * dx + dy * dy;

    if (lenSq === 0) return Math.sqrt(ax * ax + ay * ay);

    var t = -(ax * dx + ay * dy) / lenSq;
    if (t < 0) t = 0;
    else if (t > 1) t = 1;

    var projX = ax + t * dx;
    var projY = ay + t * dy;
    return Math.sqrt(projX * projX + projY * projY);
  }

  /**
   * Calcula la distancia mínima entre la posición GPS y todos los segmentos
   * de la trayectoria planificada fija.
   */
  function distanceToPlannedRouteM(lat, lng, routePoints) {
    if (!routePoints || routePoints.length === 0) return null;
    if (routePoints.length === 1) {
      return haversineM(lat, lng, routePoints[0].lat, routePoints[0].lng);
    }
    var minDist = Infinity;
    for (var i = 0; i < routePoints.length - 1; i++) {
      var a = routePoints[i];
      var b = routePoints[i + 1];
      var d = pointToSegmentDistanceM(lat, lng, a.lat, a.lng, b.lat, b.lng);
      if (d < minDist) minDist = d;
    }
    return minDist;
  }

  /* ── Motor principal ── */
  var State = {
    active: false,
    direction: 'ida',          // 'ida' (casa -> colegio) | 'retorno' (colegio -> casa)
    config: Object.assign({}, DEFAULT_CONFIG),
    student: { id: 'EST-001', name: 'Estudiante', school: 'I.E. Tecsup Arequipa' },
    origin: null,              // { lat, lng, label }
    destination: null,         // { lat, lng, label }
    plannedRoute: [],          // [{ lat, lng }, ...] FIJA durante todo el recorrido
    trail: [],                 // [{ lat, lng, ts, acc, speed }]
    startedAt: null,
    lastPos: null,
    lastUpdateTs: null,
    lastMoveTs: null,
    consecutiveWarn: 0,
    consecutiveAlert: 0,
    anomalyOpen: false,
    anomalyReason: '',
    anomalyTimer: null,
    signalTimer: null,
    sosActive: false,
    semaforo: {
      color: 'gris',           // 'verde' | 'amarillo' | 'rojo' | 'gris'
      label: 'SIN RECORRIDO',
      reason: 'Inicia un recorrido para activar el monitoreo GPS',
      deviationM: null,
      remainingM: null,
      speedMs: 0,
      etaMin: null,
      accuracyM: null,
      updatedAt: null
    }
  };

  var listeners = [];
  var lastFirestoreSyncTs = 0;
  var currentTripId = null;

  function emitChange() {
    var snapshot = getSnapshot();
    try {
      localStorage.setItem('vs_tracking_state', JSON.stringify(snapshot));
      localStorage.setItem('vs_route_status', snapshot.semaforo.color);
      if (snapshot.lastPos) {
        localStorage.setItem('vs_student_pos', JSON.stringify({
          lat: snapshot.lastPos.lat,
          lng: snapshot.lastPos.lng,
          acc: snapshot.lastPos.acc,
          ts: snapshot.lastUpdateTs
        }));
      }
    } catch (e) {}

    try {
      if (global.BroadcastChannel) {
        var bc = new BroadcastChannel('viasegura-realtime');
        bc.postMessage({
          type: 'tracking_update',
          payload: snapshot
        });
        bc.close();
      }
    } catch (e) {}

    // Sincronizar con Firestore si Firebase está configurado y listo
    try {
      if (global.ViaSeguraFirebase && global.ViaSeguraFirebase.isReady()) {
        var nowSync = Date.now();
        if (snapshot.active && snapshot.lastPos && (nowSync - lastFirestoreSyncTs >= 5000)) {
          lastFirestoreSyncTs = nowSync;
          var studentId = (snapshot.student && snapshot.student.id) || 'EST-001';
          global.ViaSeguraFirebase.updateLiveLocation(studentId, {
            studentId: studentId,
            studentName: (snapshot.student && snapshot.student.name) || 'Estudiante',
            lat: snapshot.lastPos.lat,
            lng: snapshot.lastPos.lng,
            accuracyM: snapshot.lastPos.acc || null,
            semaforo: snapshot.semaforo.color,
            deviationM: snapshot.semaforo.deviationM,
            remainingM: snapshot.semaforo.remainingM,
            tripId: currentTripId,
            ts: nowSync
          });
        }
      }
    } catch (e) {}

    // Sincronizar con MQTT si ViaSeguraMQTT está disponible y conectado
    try {
      if (global.ViaSeguraMQTT && typeof global.ViaSeguraMQTT.publishTracking === 'function') {
        global.ViaSeguraMQTT.publishTracking(snapshot);
      }
    } catch (e) {}

    listeners.forEach(function (fn) {
      try { fn(snapshot); } catch (e) {}
    });
  }

  function getSnapshot() {
    return {
      active: State.active,
      direction: State.direction,
      student: Object.assign({}, State.student),
      origin: State.origin,
      destination: State.destination,
      plannedRoute: State.plannedRoute.slice(),
      trailCount: State.trail.length,
      lastPos: State.lastPos,
      lastUpdateTs: State.lastUpdateTs,
      lastUpdateLima: State.lastUpdateTs ? formatLimaTime(State.lastUpdateTs) : '—',
      startedAt: State.startedAt,
      elapsedMin: State.startedAt ? Math.max(0, Math.floor((Date.now() - State.startedAt) / 60000)) : 0,
      sosActive: State.sosActive,
      semaforo: Object.assign({}, State.semaforo),
      mlRisk: global.ViaSeguraRiskEngine ? global.ViaSeguraRiskEngine.getLastAssessment() : null
    };
  }

  /**
   * Genera una ruta planificada fija entre origen y destino con punto intermedio realista
   * si no se proporcionó una polilínea personalizada.
   */
  function buildPlannedRoute(origin, destination, customPoints) {
    if (customPoints && customPoints.length >= 2) {
      return customPoints.slice();
    }
    var midLat = (origin.lat + destination.lat) / 2;
    var midLng = (origin.lng + destination.lng) / 2;
    return [
      { lat: origin.lat, lng: origin.lng },
      { lat: midLat, lng: midLng },
      { lat: destination.lat, lng: destination.lng }
    ];
  }

  function startJourney(opts) {
    opts = opts || {};
    State.direction = opts.direction === 'retorno' ? 'retorno' : 'ida';
    if (opts.student) State.student = Object.assign({}, State.student, opts.student);
    if (opts.config) State.config = Object.assign({}, DEFAULT_CONFIG, opts.config);

    var homePos = opts.home || { lat: -16.4135, lng: -71.5420, label: 'Domicilio' };
    var schoolPos = opts.school || { lat: -16.4090, lng: -71.5375, label: State.student.school };

    if (State.direction === 'ida') {
      State.origin = homePos;
      State.destination = schoolPos;
    } else {
      State.origin = schoolPos;
      State.destination = homePos;
    }

    // Ruta geográfica FIJA durante todo el recorrido
    State.plannedRoute = buildPlannedRoute(State.origin, State.destination, opts.plannedRoute);
    State.trail = [];
    State.startedAt = Date.now();
    State.lastUpdateTs = null;
    State.lastMoveTs = Date.now();
    State.consecutiveWarn = 0;
    State.consecutiveAlert = 0;
    State.sosActive = false;
    State.anomalyOpen = false;
    State.active = true;

    State.semaforo = {
      color: 'gris',
      label: 'BUSCANDO SEÑAL GPS',
      reason: 'Esperando primera lectura con precisión suficiente',
      deviationM: null,
      remainingM: Math.round(haversineM(State.origin.lat, State.origin.lng, State.destination.lat, State.destination.lng)),
      speedMs: 0,
      etaMin: null,
      accuracyM: null,
      updatedAt: formatLimaTime(Date.now())
    };

    currentTripId = 'trip_' + Date.now();
    try {
      if (global.ViaSeguraFirebase && global.ViaSeguraFirebase.isReady()) {
        global.ViaSeguraFirebase.saveTrip({
          id: currentTripId,
          studentId: State.student.id || 'EST-001',
          studentName: State.student.name || 'Estudiante',
          school: State.student.school || '',
          direction: State.direction,
          status: 'active',
          startedAt: State.startedAt
        });
      }
    } catch (e) {}

    if (global.ViaSeguraRiskEngine) {
      global.ViaSeguraRiskEngine.reset();
    }
    startSignalMonitor();
    emitChange();
    return getSnapshot();
  }

  function stopJourney(reasonText) {
    State.active = false;
    State.sosActive = false;
    clearInterval(State.signalTimer);
    clearTimeout(State.anomalyTimer);
    State.semaforo = {
      color: 'gris',
      label: 'RECORRIDO FINALIZADO',
      reason: reasonText || 'Sin recorrido activo · Inicia un trayecto al salir',
      deviationM: null,
      remainingM: null,
      speedMs: 0,
      etaMin: null,
      accuracyM: null,
      updatedAt: formatLimaTime(Date.now())
    };
    try {
      if (currentTripId && global.ViaSeguraFirebase && global.ViaSeguraFirebase.isReady()) {
        global.ViaSeguraFirebase.saveTrip({
          id: currentTripId,
          status: 'completed',
          endedAt: Date.now(),
          endReason: reasonText || 'Finalizado'
        });
      }
    } catch (e) {}
    try {
      if (global.ViaSeguraRiskEngine && State.trail.length > 0) {
        var sumSpd = 0;
        State.trail.forEach(function (pt) { sumSpd += (pt.speed || 0); });
        global.ViaSeguraRiskEngine.recordTripSummary({
          avgSpeedMs: sumSpd / State.trail.length,
          maxDeviationM: State.semaforo.deviationM || 0
        });
      }
    } catch (e) {}
    currentTripId = null;
    emitChange();
    return getSnapshot();
  }

  function triggerSOS(source) {
    State.sosActive = true;
    State.semaforo.color = 'rojo';
    State.semaforo.label = 'EMERGENCIA SOS ACTIVA';
    State.semaforo.reason = 'Botón SOS activado (' + (source || 'App') + ') · Máxima prioridad';
    State.semaforo.updatedAt = formatLimaTime(Date.now());
    try {
      if (global.ViaSeguraFirebase && global.ViaSeguraFirebase.isReady()) {
        global.ViaSeguraFirebase.saveAlert({
          type: 'SOS',
          source: source || 'App',
          studentId: (State.student && State.student.id) || 'EST-001',
          studentName: (State.student && State.student.name) || 'Estudiante',
          tripId: currentTripId,
          lat: State.lastPos ? State.lastPos.lat : null,
          lng: State.lastPos ? State.lastPos.lng : null,
          status: 'open',
          ts: Date.now()
        });
      }
    } catch (e) {}
    emitChange();
  }

  function clearSOS() {
    State.sosActive = false;
    if (State.lastPos) {
      processPosition(State.lastPos.lat, State.lastPos.lng, State.lastPos.acc, State.lastPos.speed);
    } else {
      emitChange();
    }
  }

  /**
   * Procesa una nueva lectura GPS con filtros de precisión y motor de anomalías.
   */
  function processPosition(lat, lng, accuracyM, rawSpeedMs) {
    if (!State.active) return null;

    var now = Date.now();
    var acc = typeof accuracyM === 'number' ? Math.round(accuracyM) : 20;

    // 1. Filtro de precisión GPS insuficiente -> Estado Gris (Desconocido)
    if (acc > State.config.maxGpsAccuracyM) {
      if (!State.sosActive) {
        State.semaforo.color = 'gris';
        State.semaforo.label = 'PRECISIÓN GPS INSUFICIENTE';
        State.semaforo.reason = 'Precisión actual ±' + acc + ' m (máx. ' + State.config.maxGpsAccuracyM + ' m)';
        State.semaforo.accuracyM = acc;
        State.semaforo.updatedAt = formatLimaTime(now);
      }
      State.lastUpdateTs = now;
      emitChange();
      return getSnapshot();
    }

    // Calcular velocidad si el sensor no la entrega
    var speedMs = typeof rawSpeedMs === 'number' && rawSpeedMs >= 0 ? rawSpeedMs : 0;
    if (State.lastPos && State.lastUpdateTs && (!rawSpeedMs || rawSpeedMs < 0)) {
      var dtSec = (now - State.lastUpdateTs) / 1000;
      if (dtSec > 0.5) {
        var stepM = haversineM(State.lastPos.lat, State.lastPos.lng, lat, lng);
        speedMs = stepM / dtSec;
      }
    }

    // Detectar si está en movimiento o detenido
    if (speedMs >= State.config.stopSpeedThresholdMs) {
      State.lastMoveTs = now;
    }

    // Detectar regreso inesperado hacia el origen
    var returningToOrigin = false;
    if (State.lastPos && State.origin && State.destination) {
      var prevDistDest = haversineM(State.lastPos.lat, State.lastPos.lng, State.destination.lat, State.destination.lng);
      var currDistDest = haversineM(lat, lng, State.destination.lat, State.destination.lng);
      var prevDistOrig = haversineM(State.lastPos.lat, State.lastPos.lng, State.origin.lat, State.origin.lng);
      var currDistOrig = haversineM(lat, lng, State.origin.lat, State.origin.lng);
      if (currDistDest - prevDistDest > 25 && prevDistOrig - currDistOrig > 25 && State.trail.length > 3) {
        returningToOrigin = true;
      }
    }

    State.lastPos = { lat: lat, lng: lng, acc: acc, speed: speedMs };
    State.lastUpdateTs = now;
    State.trail.push({ lat: lat, lng: lng, ts: now, acc: acc, speed: speedMs });

    // 2. Calcular desviación contra ruta fija y distancia restante al destino
    var devM = distanceToPlannedRouteM(lat, lng, State.plannedRoute);
    var remM = State.destination ? haversineM(lat, lng, State.destination.lat, State.destination.lng) : 0;
    var effSpeed = speedMs > 0.3 ? speedMs : State.config.expectedWalkSpeedMs;
    var etaMin = Math.max(1, Math.round(remM / effSpeed / 60));

    State.semaforo.deviationM = devM !== null ? Math.round(devM) : null;
    State.semaforo.remainingM = Math.round(remM);
    State.semaforo.speedMs = Number(speedMs.toFixed(2));
    State.semaforo.etaMin = etaMin;
    State.semaforo.accuracyM = acc;
    State.semaforo.updatedAt = formatLimaTime(now);

    if (global.ViaSeguraRiskEngine) {
      global.ViaSeguraRiskEngine.evaluate({
        lat: lat,
        lng: lng,
        speedMs: speedMs,
        deviationM: devM,
        remainingM: remM,
        nearSafePoint: remM <= 60,
        ts: now
      });
    }

    // Prioridad máxima: si hay SOS activo, no sobrescribir rojo
    if (State.sosActive) {
      emitChange();
      return getSnapshot();
    }

    // 3. Evaluar llegada confirmada (< 35m del destino)
    if (remM <= 35) {
      State.consecutiveWarn = 0;
      State.consecutiveAlert = 0;
      State.semaforo.color = 'verde';
      State.semaforo.label = 'LLEGADA CONFIRMADA';
      State.semaforo.reason = 'Has llegado a ' + (State.destination.label || 'tu destino');
      emitChange();
      return getSnapshot();
    }

    // 4. Evaluar reglas de desviación con persistencia temporal
    var stoppedSec = State.lastMoveTs ? (now - State.lastMoveTs) / 1000 : 0;

    if (devM !== null && devM > State.config.devAlertMinM) {
      State.consecutiveAlert++;
      State.consecutiveWarn++;
    } else if (devM !== null && devM > State.config.devNormalMaxM) {
      State.consecutiveAlert = 0;
      State.consecutiveWarn++;
    } else {
      State.consecutiveAlert = 0;
      State.consecutiveWarn = 0;
    }

    if (State.consecutiveAlert >= State.config.persistenceCount) {
      State.semaforo.color = 'rojo';
      State.semaforo.label = 'ALERTA PRIORITARIA · FUERA DE RUTA';
      State.semaforo.reason = 'Desviación persistente de ' + Math.round(devM) + ' m (> ' + State.config.devAlertMinM + ' m)';
      openAnomalyModal('Desviación superior a ' + State.config.devAlertMinM + ' m respecto a la ruta segura.');
    } else if (State.consecutiveWarn >= State.config.persistenceCount) {
      State.semaforo.color = 'amarillo';
      State.semaforo.label = 'PRECAUCIÓN · DESVIACIÓN DE RUTA';
      State.semaforo.reason = 'Desviación de ' + Math.round(devM) + ' m respecto a la ruta establecida';
      openAnomalyModal('Te alejaste ' + Math.round(devM) + ' m de tu ruta planificada.');
    } else if (stoppedSec >= State.config.stopEscalateSec) {
      State.semaforo.color = 'rojo';
      State.semaforo.label = 'PARADA PROLONGADA SIN RESPUESTA';
      State.semaforo.reason = 'Detenido más de ' + Math.round(stoppedSec / 60) + ' min';
      openAnomalyModal('Detención prolongada detectada (' + Math.round(stoppedSec / 60) + ' min).');
    } else if (stoppedSec >= State.config.stopConfirmSec) {
      State.semaforo.color = 'amarillo';
      State.semaforo.label = 'PARADA PROLONGADA DETECTADA';
      State.semaforo.reason = 'Sin desplazamiento durante ' + Math.round(stoppedSec / 60) + ' min';
      openAnomalyModal('Tu recorrido está detenido hace ' + Math.round(stoppedSec / 60) + ' minutos.');
    } else if (speedMs > State.config.maxExpectedSpeedMs) {
      State.semaforo.color = 'amarillo';
      State.semaforo.label = 'VELOCIDAD INUSUAL DETECTADA';
      State.semaforo.reason = 'Velocidad de ' + Math.round(speedMs * 3.6) + ' km/h supera el patrón peatonal';
      openAnomalyModal('Detectamos una velocidad inusual (' + Math.round(speedMs * 3.6) + ' km/h).');
    } else if (returningToOrigin) {
      State.semaforo.color = 'amarillo';
      State.semaforo.label = 'CAMBIO DE DIRECCIÓN';
      State.semaforo.reason = 'Desplazamiento en sentido inverso hacia el origen';
      openAnomalyModal('Detectamos un regreso inesperado hacia tu punto de origen.');
    } else {
      State.semaforo.color = 'verde';
      State.semaforo.label = 'SEGURO · EN RUTA';
      State.semaforo.reason = 'Dentro de la ruta establecida (' + Math.round(devM || 0) + ' m)';
    }

    emitChange();
    return getSnapshot();
  }

  /* ── Monitor de pérdida de señal GPS ── */
  function startSignalMonitor() {
    clearInterval(State.signalTimer);
    State.signalTimer = setInterval(function () {
      if (!State.active || State.sosActive) return;
      if (!State.lastUpdateTs) return;
      var ageSec = (Date.now() - State.lastUpdateTs) / 1000;
      if (ageSec > State.config.signalLossSec && State.semaforo.color !== 'gris') {
        State.semaforo.color = 'gris';
        State.semaforo.label = 'SEÑAL GPS PERDIDA';
        State.semaforo.reason = 'Sin actualización hace ' + Math.round(ageSec) + ' s';
        emitChange();
      }
    }, 5000);
  }

  /* ── Modal interactivo de anomalía ── */
  function openAnomalyModal(reasonText) {
    if (State.anomalyOpen || State.sosActive) return;
    State.anomalyOpen = true;
    State.anomalyReason = reasonText;

    var modal = document.getElementById('vs-anomaly-modal');
    if (modal) {
      var reasonEl = document.getElementById('vs-anomaly-reason');
      if (reasonEl) reasonEl.textContent = reasonText || '';
      modal.style.display = 'flex';
    }

    clearTimeout(State.anomalyTimer);
    State.anomalyTimer = setTimeout(function () {
      if (State.anomalyOpen) {
        // Sin respuesta tras el tiempo configurado -> escalar alerta
        respondAnomaly('escalate');
      }
    }, State.config.modalTimeoutSec * 1000);
  }

  function respondAnomaly(action) {
    clearTimeout(State.anomalyTimer);
    State.anomalyOpen = false;
    var modal = document.getElementById('vs-anomaly-modal');
    if (modal) modal.style.display = 'none';

    if (action === 'ok') {
      State.consecutiveWarn = 0;
      State.consecutiveAlert = 0;
      State.lastMoveTs = Date.now();
      State.semaforo.color = 'verde';
      State.semaforo.label = 'CONFIRMADO POR ESTUDIANTE';
      State.semaforo.reason = 'El estudiante confirmó que se encuentra bien';
      emitChange();
    } else if (action === 'help' || action === 'escalate') {
      triggerSOS(action === 'escalate' ? 'Escalamiento automático sin respuesta' : 'Confirmación de ayuda en anomalía');
    } else if (action === 'contact') {
      State.semaforo.color = 'amarillo';
      State.semaforo.label = 'SOLICITUD DE CONTACTO';
      State.semaforo.reason = 'Notificando al apoderado autorizado';
      emitChange();
    }
  }

  function onUpdate(fn) {
    if (typeof fn === 'function') listeners.push(fn);
  }

  global.ViaSeguraTracking = {
    startJourney: startJourney,
    stopJourney: stopJourney,
    processPosition: processPosition,
    triggerSOS: triggerSOS,
    clearSOS: clearSOS,
    respondAnomaly: respondAnomaly,
    getSnapshot: getSnapshot,
    onUpdate: onUpdate,
    formatLimaTime: formatLimaTime,
    haversineM: haversineM,
    distanceToPlannedRouteM: distanceToPlannedRouteM,
    CONFIG: State.config
  };

})(window);
