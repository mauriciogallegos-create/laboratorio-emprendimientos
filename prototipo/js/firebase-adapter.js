/*
 * VíaSegura Perú - Adaptador de Firebase (Auth + Cloud Firestore)
 * ----------------------------------------------------
 * Carga el SDK de Firebase (compat) de forma perezosa SOLO si existe una
 * configuración válida en js/firebase-config.js (window.VIA_SEGURA_FIREBASE_CONFIG).
 * Si no hay configuración, la app sigue funcionando con localStorage como fallback.
 *
 * Colecciones Firestore soportadas:
 *   users, students, guardians, institutions, trips,
 *   liveLocations, alerts, incidents, devices, visionEvents
 */
(function () {
  'use strict';

  var SDK_VERSION = '10.12.2';
  var CDN = 'https://www.gstatic.com/firebasejs/' + SDK_VERSION + '/';
  var SCRIPTS = [
    'firebase-app-compat.js',
    'firebase-auth-compat.js',
    'firebase-firestore-compat.js'
  ];

  var state = {
    ready: false,
    loading: false,
    initPromise: null,
    app: null,
    auth: null,
    db: null
  };

  function getConfig() {
    return window.VIA_SEGURA_FIREBASE_CONFIG || window.VIASEGURA_FIREBASE_CONFIG || {};
  }

  function isConfigured() {
    var cfg = getConfig();
    return !!(cfg && cfg.apiKey && cfg.projectId && cfg.appId);
  }

  function loadScript(src) {
    return new Promise(function (resolve, reject) {
      var s = document.createElement('script');
      s.src = src;
      s.async = false;
      s.onload = function () { resolve(); };
      s.onerror = function () { reject(new Error('No se pudo cargar ' + src)); };
      document.head.appendChild(s);
    });
  }

  function loadSdk() {
    return SCRIPTS.reduce(function (chain, name) {
      return chain.then(function () { return loadScript(CDN + name); });
    }, Promise.resolve());
  }

  function init() {
    if (state.ready) return Promise.resolve(true);
    if (state.initPromise) return state.initPromise;
    if (!isConfigured()) return Promise.resolve(false);
    state.loading = true;
    state.initPromise = loadSdk()
      .then(function () {
        if (!window.firebase) throw new Error('Firebase no disponible');
        var cfg = getConfig();
        state.app = window.firebase.apps && window.firebase.apps.length
          ? window.firebase.app()
          : window.firebase.initializeApp(cfg);
        state.auth = window.firebase.auth();
        state.db = window.firebase.firestore();
        try {
          state.db.enablePersistence({ synchronizeTabs: true }).catch(function () {});
        } catch (e) {}
        state.ready = true;
        state.loading = false;
        window.dispatchEvent(new CustomEvent('viasegura:firebase-ready'));
        return true;
      })
      .catch(function (err) {
        console.warn('[ViaSegura][Firebase]', err.message);
        state.loading = false;
        state.initPromise = null;
        return false;
      });
    return state.initPromise;
  }

  function signIn(email, password) {
    if (!state.ready) return Promise.reject(new Error('Firebase no configurado.'));
    return state.auth.signInWithEmailAndPassword(email, password).then(function (cred) {
      return cred.user;
    });
  }

  function registerUser(email, password, profile) {
    if (!state.ready) return Promise.reject(new Error('Firebase no configurado.'));
    return state.auth.createUserWithEmailAndPassword(email, password).then(function (cred) {
      var user = cred.user;
      if (state.db && user) {
        var docData = Object.assign({
          uid: user.uid,
          email: email,
          role: 'student',
          createdAt: window.firebase.firestore.FieldValue.serverTimestamp()
        }, profile || {});
        return state.db.collection('users').doc(user.uid).set(docData, { merge: true }).then(function () {
          return user;
        });
      }
      return user;
    });
  }

  function signOut() {
    if (!state.ready) return Promise.resolve(true);
    return state.auth.signOut();
  }

  function onAuthStateChanged(cb) {
    if (!state.ready) return function () {};
    return state.auth.onAuthStateChanged(cb);
  }

  function getUserProfile(uid) {
    if (!state.ready || !uid) return Promise.resolve(null);
    return state.db.collection('users').doc(uid).get().then(function (doc) {
      return doc.exists ? doc.data() : null;
    });
  }

  function collection(name) {
    if (!state.ready) throw new Error('Firebase no configurado.');
    return state.db.collection(name);
  }

  function serverTs() {
    return window.firebase && window.firebase.firestore
      ? window.firebase.firestore.FieldValue.serverTimestamp()
      : Date.now();
  }

  function saveTrip(tripData) {
    if (!state.ready || !tripData) return Promise.resolve(null);
    var id = tripData.id || ('trip_' + Date.now());
    return state.db.collection('trips').doc(id).set(
      Object.assign({}, tripData, { updatedAt: serverTs() }),
      { merge: true }
    ).then(function () { return id; }).catch(function () { return null; });
  }

  function updateLiveLocation(studentId, locData) {
    if (!state.ready || !studentId || !locData) return Promise.resolve(false);
    return state.db.collection('liveLocations').doc(String(studentId)).set(
      Object.assign({}, locData, { updatedAt: serverTs() }),
      { merge: true }
    ).then(function () { return true; }).catch(function () { return false; });
  }

  function listenLiveLocation(studentId, cb) {
    if (!state.ready || !studentId || typeof cb !== 'function') return function () {};
    return state.db.collection('liveLocations').doc(String(studentId)).onSnapshot(
      function (doc) {
        if (doc.exists) cb(doc.data());
      },
      function (err) {
        console.warn('[ViaSegura][Firestore liveLocations]', err.message);
      }
    );
  }

  function saveAlert(alertData) {
    if (!state.ready || !alertData) return Promise.resolve(null);
    return state.db.collection('alerts').add(
      Object.assign({}, alertData, { createdAt: serverTs() })
    ).then(function (ref) { return ref.id; }).catch(function () { return null; });
  }

  function saveIncident(incidentData) {
    if (!state.ready || !incidentData) return Promise.resolve(null);
    return state.db.collection('incidents').add(
      Object.assign({}, incidentData, { createdAt: serverTs() })
    ).then(function (ref) { return ref.id; }).catch(function () { return null; });
  }

  function saveVisionEvent(eventData) {
    if (!state.ready || !eventData) return Promise.resolve(null);
    return state.db.collection('visionEvents').add(
      Object.assign({}, eventData, { createdAt: serverTs() })
    ).then(function (ref) { return ref.id; }).catch(function () { return null; });
  }

  // Auto-inicializar si hay credenciales configuradas
  if (isConfigured()) {
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', init);
    } else {
      init();
    }
  }

  window.ViaSeguraFirebase = {
    isConfigured: isConfigured,
    isReady: function () { return state.ready; },
    init: init,
    signIn: signIn,
    registerUser: registerUser,
    signOut: signOut,
    onAuthStateChanged: onAuthStateChanged,
    getUserProfile: getUserProfile,
    collection: collection,
    saveTrip: saveTrip,
    updateLiveLocation: updateLiveLocation,
    listenLiveLocation: listenLiveLocation,
    saveAlert: saveAlert,
    saveIncident: saveIncident,
    saveVisionEvent: saveVisionEvent
  };
})();
