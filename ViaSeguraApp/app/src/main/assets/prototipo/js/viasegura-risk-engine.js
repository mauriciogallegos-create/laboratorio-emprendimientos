/*
 * VíaSegura 3.0 — Smart Risk Engine (Evaluación experimental por Machine Learning)
 * -------------------------------------------------------------------------------
 * Motor de detección de anomalías en trayectoria peatonal inspirado en Isolation Forest
 * y análisis estadístico de series temporales (puro JS, sin dependencias externas).
 *
 * Señales evaluadas:
 *   1. Paradas prolongadas imprevistas (> 4 min detenido fuera de punto seguro).
 *   2. Varianza abrupta de velocidad (cambios incompatibles con marcha a pie).
 *   3. Inversión o retroceso de trayectoria (aumento sostenido de distancia al destino).
 *   4. Desviación recurrente del corredor planificado.
 *
 * Nota: Resultado etiquetado formalmente como "Evaluación experimental por Machine Learning".
 * Nunca reemplaza ni bloquea el botón SOS ni las reglas deterministas de geocerca.
 */
(function (global) {
  'use strict';

  var HISTORY_KEY = 'vs_ml_trip_history';
  var MAX_WINDOW = 24;
  var STOP_THRESHOLD_MS = 0.35; // < 0.35 m/s (~1.26 km/h) considerado detenido
  var PROLONGED_STOP_MS = 4 * 60 * 1000; // 4 minutos

  var windowSamples = [];
  var stoppedSinceTs = null;
  var lastAssessment = {
    score: 0.0,
    level: 'bajo',
    reasons: ['Sin anomalías detectadas en el desplazamiento'],
    label: 'Evaluación experimental por Machine Learning',
    sampleCount: 0,
    ts: null
  };

  function reset() {
    windowSamples = [];
    stoppedSinceTs = null;
    lastAssessment = {
      score: 0.0,
      level: 'bajo',
      reasons: ['Esperando muestras de desplazamiento'],
      label: 'Evaluación experimental por Machine Learning',
      sampleCount: 0,
      ts: Date.now()
    };
    return lastAssessment;
  }

  function loadHistoryStats() {
    try {
      var raw = JSON.parse(localStorage.getItem(HISTORY_KEY) || '[]');
      if (!Array.isArray(raw) || raw.length === 0) {
        return { meanSpeedMs: 1.25, stdSpeedMs: 0.45 }; // marcha peatonal típica ~4.5 km/h
      }
      var sum = 0;
      raw.forEach(function (t) { sum += (t.avgSpeedMs || 1.25); });
      var mean = sum / raw.length;
      var sq = 0;
      raw.forEach(function (t) {
        var d = (t.avgSpeedMs || 1.25) - mean;
        sq += d * d;
      });
      var std = Math.max(0.35, Math.sqrt(sq / raw.length));
      return { meanSpeedMs: mean, stdSpeedMs: std };
    } catch (e) {
      return { meanSpeedMs: 1.25, stdSpeedMs: 0.45 };
    }
  }

  function recordTripSummary(summary) {
    try {
      var raw = JSON.parse(localStorage.getItem(HISTORY_KEY) || '[]');
      if (!Array.isArray(raw)) raw = [];
      raw.push({
        avgSpeedMs: typeof summary.avgSpeedMs === 'number' ? summary.avgSpeedMs : 1.25,
        maxDeviationM: typeof summary.maxDeviationM === 'number' ? summary.maxDeviationM : 0,
        ts: Date.now()
      });
      if (raw.length > 30) raw = raw.slice(-30);
      localStorage.setItem(HISTORY_KEY, JSON.stringify(raw));
    } catch (e) {}
  }

  /**
   * Evalúa una nueva muestra de telemetría GPS y devuelve el índice de riesgo [0.0, 1.0].
   */
  function evaluate(sample) {
    if (!sample || typeof sample.lat !== 'number' || typeof sample.lng !== 'number') {
      return lastAssessment;
    }

    var now = sample.ts || Date.now();
    var speed = typeof sample.speedMs === 'number' && isFinite(sample.speedMs) ? Math.max(0, sample.speedMs) : 0;
    var devM = typeof sample.deviationM === 'number' && isFinite(sample.deviationM) ? Math.max(0, sample.deviationM) : 0;
    var remM = typeof sample.remainingM === 'number' && isFinite(sample.remainingM) ? Math.max(0, sample.remainingM) : null;
    var nearSafePoint = !!sample.nearSafePoint;

    windowSamples.push({
      lat: sample.lat,
      lng: sample.lng,
      speedMs: speed,
      deviationM: devM,
      remainingM: remM,
      ts: now
    });
    if (windowSamples.length > MAX_WINDOW) windowSamples.shift();

    var riskScore = 0.0;
    var reasons = [];

    // 1. Parada prolongada imprevista (> 4 min fuera de punto seguro)
    if (speed < STOP_THRESHOLD_MS && !nearSafePoint) {
      if (!stoppedSinceTs) stoppedSinceTs = now;
      var stopElapsed = now - stoppedSinceTs;
      if (stopElapsed >= PROLONGED_STOP_MS) {
        var stopFactor = Math.min(0.40, 0.25 + ((stopElapsed - PROLONGED_STOP_MS) / 600000) * 0.15);
        riskScore += stopFactor;
        var mins = Math.round(stopElapsed / 60000);
        reasons.push('Parada prolongada imprevista (' + mins + ' min detenido fuera de punto seguro)');
      }
    } else {
      stoppedSinceTs = null;
    }

    // 2. Varianza abrupta de velocidad (incompatible con marcha a pie)
    var baseline = loadHistoryStats();
    if (speed > 5.5) {
      // > ~20 km/h (posible vehículo no previsto en ruta peatonal)
      riskScore += 0.30;
      reasons.push('Velocidad atípica para ruta peatonal (' + (speed * 3.6).toFixed(1) + ' km/h)');
    } else if (windowSamples.length >= 4) {
      var speeds = windowSamples.slice(-6).map(function (s) { return s.speedMs; });
      var meanW = speeds.reduce(function (a, b) { return a + b; }, 0) / speeds.length;
      var varW = speeds.reduce(function (a, b) { return a + Math.pow(b - meanW, 2); }, 0) / speeds.length;
      var stdW = Math.sqrt(varW);
      if (stdW > Math.max(1.4, baseline.stdSpeedMs * 2.5)) {
        riskScore += 0.20;
        reasons.push('Varianza abrupta en el ritmo de desplazamiento');
      }
    }

    // 3. Inversión o retroceso de trayectoria (camina en sentido opuesto al destino)
    var remSamples = windowSamples.filter(function (s) { return s.remainingM !== null; });
    if (remSamples.length >= 4) {
      var recent = remSamples.slice(-5);
      var increases = 0;
      for (var i = 1; i < recent.length; i++) {
        if (recent[i].remainingM - recent[i - 1].remainingM > 12) increases++;
      }
      var netBacktrack = recent[recent.length - 1].remainingM - recent[0].remainingM;
      if (increases >= 3 && netBacktrack > 60) {
        riskScore += 0.25;
        reasons.push('Retroceso sostenido respecto al destino (+' + Math.round(netBacktrack) + ' m)');
      }
    }

    // 4. Desviación recurrente del corredor planificado
    if (windowSamples.length >= 3) {
      var last3 = windowSamples.slice(-3);
      var highDevCount = last3.filter(function (s) { return s.deviationM > 60; }).length;
      if (highDevCount >= 3 || devM >= 120) {
        riskScore += Math.min(0.35, 0.18 + (devM / 400) * 0.17);
        reasons.push('Desviación recurrente del corredor (' + Math.round(devM) + ' m)');
      }
    }

    riskScore = Math.max(0, Math.min(1, Number(riskScore.toFixed(2))));
    var level = riskScore >= 0.60 ? 'alto' : riskScore >= 0.30 ? 'moderado' : 'bajo';
    if (reasons.length === 0) {
      reasons.push('Patrón de desplazamiento normal dentro del historial');
    }

    lastAssessment = {
      score: riskScore,
      level: level,
      reasons: reasons,
      label: 'Evaluación experimental por Machine Learning',
      sampleCount: windowSamples.length,
      ts: now
    };
    return lastAssessment;
  }

  function getLastAssessment() {
    return lastAssessment;
  }

  global.ViaSeguraRiskEngine = {
    evaluate: evaluate,
    reset: reset,
    recordTripSummary: recordTripSummary,
    getLastAssessment: getLastAssessment
  };
})(window);
