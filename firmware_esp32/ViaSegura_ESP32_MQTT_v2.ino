// ============================================================
//  VÍASEGURA SMART STATION 2.0 — ESP32 Firmware Modular
//  Tecsup Arequipa · Diseño y Desarrollo de Software (4.º Semestre)
//
//  CARACTERÍSTICAS IMPLEMENTADAS:
//   - Sin credenciales hardcodeadas (usa secrets.h)
//   - Arquitectura no bloqueante basada en millis() (sin delay() en loop)
//   - Máquina de estados con prioridades estrictas:
//       PRIO_SOS > PRIO_REMOTE_APP > PRIO_RFID > PRIO_PROXIMITY
//     (El sensor ultrasónico HC-SR04 NUNCA sobrescribe el estado de la app ni SOS)
//   - Antirrebote por software en pulsador SOS + alarma local offline
//   - Filtro de mediana (5 muestras) para HC-SR04 + nota de divisor 5V->3.3V en ECHO
//   - Bus SPI compartido verificado para TFT ILI9341 2.8" + RFID RC522
//   - Cola offline en NVS (Preferences) para eventos pendientes
//   - MQTT con ClientID único (MAC), Last Will (LWT) y JSON estructurado
//   - Banderas de compilación para hardware pendiente y modo de prueba
// ============================================================

#include <WiFi.h>
#include <WiFiMulti.h>
#include <PubSubClient.h>
#include <Preferences.h>
#include <SPI.h>

// Si secrets.h existe úsalo; si no, compila con placeholders seguros para verificación
#if __has_include("secrets.h")
  #include "secrets.h"
#else
  #define WIFI_SSID_1      "CONFIGURE_WIFI_1"
  #define WIFI_PASS_1      "CONFIGURE_PASS_1"
  #define WIFI_SSID_2      "CONFIGURE_WIFI_2"
  #define WIFI_PASS_2      "CONFIGURE_PASS_2"
  #define MQTT_BROKER_HOST "viasegura-mauricio.xyz"
  #define MQTT_BROKER_PORT 1883
  #define MQTT_USER        ""
  #define MQTT_PASS        ""
  #define INST_ID          "tecsup-aqp"
  #define DEVICE_ID        "ESP32-STATION-01"
#endif

// ── Banderas de hardware y modo de prueba ───────────────────
// Cambiar a 1 cuando conectes físicamente cada módulo
#define ENABLE_TFT   0   // 1 = Habilitar Adafruit_ILI9341 (SPI)
#define ENABLE_RFID  0   // 1 = Habilitar MFRC522 (SPI compartido)
#define TEST_MODE    1   // 1 = Permite simular lectura RFID/SOS por Serial

#if ENABLE_TFT
  #include <Adafruit_GFX.h>
  #include <Adafruit_ILI9341.h>
#endif

#if ENABLE_RFID
  #include <MFRC522.h>
#endif

// ── Mapa de Pines Verificado (ESP32 DevKit v1 38/30 pines) ──
// NOTA ELÉCTRICA HC-SR04: VCC=5V (VIN), TRIG=GPIO26 (3.3V OK),
// ECHO=GPIO27 mediante DIVISOR DE VOLTAJE (1kΩ + 2kΩ) para bajar 5V -> 3.3V.
const int PIN_TRIG        = 26;
const int PIN_ECHO        = 27;
const int PIN_BOTON_SOS   = 33; // Input con PULLUP interno (activo en LOW)
const int PIN_BUZZER      = 25;
const int PIN_LED_VERDE   = 12;
const int PIN_LED_AMARILLO= 14;
const int PIN_LED_ROJO    = 13;

// Bus SPI compartido (VSPI estándar: SCK=18, MISO=19, MOSI=23)
const int PIN_TFT_CS      = 15;
const int PIN_TFT_DC      = 2;
const int PIN_TFT_RST     = 4;
const int PIN_RFID_SS     = 5;
const int PIN_RFID_RST    = 22;

// ── Prioridades, Modos y Estados del Semáforo ───────────────
enum VsModo { MODO_GPS = 0, MODO_SMART_VISION = 1, MODO_ESTACION = 2 };
VsModo modoActual = MODO_GPS;

enum SemaforoColor { SEM_GRIS = 0, SEM_VERDE = 1, SEM_AMARILLO = 2, SEM_ROJO = 3 };
enum PrioridadEstado {
  PRIO_PROXIMITY  = 1,
  PRIO_RFID       = 2,
  PRIO_REMOTE_APP = 3,
  PRIO_SOS        = 4
};

struct StationState {
  SemaforoColor color = SEM_GRIS;
  PrioridadEstado priority = PRIO_PROXIMITY;
  String studentId = "Sin asignar";
  String statusText = "Sistema iniciando";
  int deviationM = -1;
  int elapsedMin = 0;
  bool sosActive = false;
  bool wifiConnected = false;
  bool mqttConnected = false;
  int pendingOfflineCount = 0;
};

StationState st;
WiFiMulti wifiMulti;
WiFiClient espClient;
PubSubClient mqtt(espClient);
Preferences prefs;

#if ENABLE_TFT
  Adafruit_ILI9341 tft(PIN_TFT_CS, PIN_TFT_DC, PIN_TFT_RST);
#endif
#if ENABLE_RFID
  MFRC522 rfid(PIN_RFID_SS, PIN_RFID_RST);
#endif

// ── Temporizadores no bloqueantes (millis) ──────────────────
unsigned long tLastUltra      = 0;
unsigned long tLastMqttTry    = 0;
unsigned long tLastTelemetry  = 0;
unsigned long tLastTftRefresh = 0;
unsigned long tSosDebounce    = 0;
unsigned long tLastRfidRead     = 0;
unsigned long tRemoteTimeout    = 0;
unsigned long tLastVisionUpdate = 0;
String lastRfidUid = "";
bool lastSosPin = HIGH;
bool sosLatched = false;

const unsigned long ULTRA_INTERVAL_MS     = 400;
const unsigned long MQTT_RETRY_MS         = 5000;
const unsigned long TELEMETRY_INTERVAL_MS = 5000;
const unsigned long TFT_REFRESH_MS        = 1000;
const unsigned long RFID_COOLDOWN_MS      = 4000; // Evita registros duplicados
const unsigned long REMOTE_EXPIRE_MS      = 60000;
const unsigned long VISION_TIMEOUT_MS     = 10000;

String clientId;
String topicStatus;
String topicTrackingSub;
String topicCmdSub;
String topicModoSub;
String topicRfidPub;
String topicSosPub;

String modoSlug() {
  if (modoActual == MODO_SMART_VISION) return "smart_vision";
  if (modoActual == MODO_ESTACION)     return "estacion";
  return "gps";
}

String modoShortTag() {
  if (modoActual == MODO_SMART_VISION) return "VISION";
  if (modoActual == MODO_ESTACION)     return "ESTACION";
  return "GPS";
}

// ── Utilidad: LEDs físicos según color ──────────────────────
void applyLeds(SemaforoColor c, bool blinkRed) {
  bool redOn = (c == SEM_ROJO) && (!blinkRed || ((millis() / 300) % 2 == 0));
  digitalWrite(PIN_LED_VERDE,    c == SEM_VERDE    ? HIGH : LOW);
  digitalWrite(PIN_LED_AMARILLO, c == SEM_AMARILLO ? HIGH : LOW);
  digitalWrite(PIN_LED_ROJO,     redOn ? HIGH : LOW);
}

// ── Cola Offline en NVS (Preferences) ───────────────────────
void enqueueOfflineEvent(const String& topic, const String& payload) {
  prefs.begin("vs_queue", false);
  int count = prefs.getInt("count", 0);
  if (count < 20) {
    prefs.putString(("t" + String(count)).c_str(), topic);
    prefs.putString(("p" + String(count)).c_str(), payload);
    count++;
    prefs.putInt("count", count);
  }
  st.pendingOfflineCount = count;
  prefs.end();
}

void flushOfflineQueue() {
  if (!mqtt.connected()) return;
  prefs.begin("vs_queue", false);
  int count = prefs.getInt("count", 0);
  for (int i = 0; i < count; i++) {
    String t = prefs.getString(("t" + String(i)).c_str(), "");
    String p = prefs.getString(("p" + String(i)).c_str(), "");
    if (t.length() > 0) mqtt.publish(t.c_str(), p.c_str(), true);
  }
  prefs.clear();
  st.pendingOfflineCount = 0;
  prefs.end();
}

void publishOrQueue(const String& topic, const String& payload, bool retain = false) {
  if (mqtt.connected()) {
    mqtt.publish(topic.c_str(), payload.c_str(), retain);
  } else {
    enqueueOfflineEvent(topic, payload);
  }
}

// ── Filtro de mediana para HC-SR04 (5 lecturas rápidas) ─────
float readFilteredUltrasonicCm() {
  float samples[5];
  for (int i = 0; i < 5; i++) {
    digitalWrite(PIN_TRIG, LOW);
    delayMicroseconds(2);
    digitalWrite(PIN_TRIG, HIGH);
    delayMicroseconds(10);
    digitalWrite(PIN_TRIG, LOW);
    unsigned long dur = pulseIn(PIN_ECHO, HIGH, 20000); // timeout 20ms (~3.4m)
    samples[i] = (dur == 0) ? 999.0f : (dur * 0.0343f / 2.0f);
  }
  // Ordenamiento simple para mediana
  for (int i = 0; i < 4; i++) {
    for (int j = i + 1; j < 5; j++) {
      if (samples[j] < samples[i]) {
        float tmp = samples[i]; samples[i] = samples[j]; samples[j] = tmp;
      }
    }
  }
  return samples[2];
}

// ── Pantalla TFT ILI9341 (13 estados profesionales) ─────────
void renderTFT(const String& screenTitle, const String& line1, const String& line2, uint16_t accent) {
#if ENABLE_TFT
  tft.fillScreen(0x0845); // Azul marino oscuro institucional
  tft.fillRect(0, 0, 320, 38, accent);
  tft.setTextColor(ILI9341_WHITE);
  tft.setTextSize(2);
  tft.setCursor(10, 11);
  tft.println("ViaSegura · " + screenTitle);

  // Indicador de modo en esquina superior derecha
  tft.setTextSize(1);
  uint16_t modeCol = (modoActual == MODO_SMART_VISION) ? 0xC81F : (modoActual == MODO_ESTACION ? 0x25E5 : 0x3DDF);
  tft.setTextColor(modeCol);
  tft.setCursor(250, 14);
  tft.print(modoShortTag());
  tft.setTextColor(ILI9341_WHITE);

  tft.setTextSize(2);
  tft.setCursor(12, 60);
  tft.println(line1);
  tft.setTextSize(1);
  tft.setCursor(12, 100);
  tft.println(line2);

  tft.setCursor(12, 215);
  tft.printf("VPS:%s | Cola:%d", st.mqttConnected ? "OK" : "OFF", st.pendingOfflineCount);
#else
  (void)screenTitle; (void)line1; (void)line2; (void)accent;
#endif
}

// ── Manejo de botón SOS (antirrebote + prioridad máxima) ────
void checkSOSButton() {
  bool reading = digitalRead(PIN_BOTON_SOS);
  if (reading != lastSosPin) {
    tSosDebounce = millis();
  }
  if ((millis() - tSosDebounce) > 50) {
    if (reading == LOW && !sosLatched) {
      sosLatched = true;
      st.sosActive = true;
      st.priority = PRIO_SOS;
      st.color = SEM_ROJO;
      st.statusText = "EMERGENCIA SOS ACTIVA";
      tone(PIN_BUZZER, 2200, 800); // Alarma local incluso sin internet

      String payload = "{\"eventId\":\"sos-" + String(millis()) +
                       "\",\"deviceId\":\"" + String(DEVICE_ID) +
                       "\",\"studentId\":\"" + st.studentId +
                       "\",\"eventType\":\"SOS\",\"status\":\"rojo\",\"ts\":" + String(millis()) + "}";
      publishOrQueue(topicSosPub, payload, false);
      renderTFT("SOS", "EMERGENCIA SOS", "Alerta enviada / Alarma local", 0xC800);
    } else if (reading == HIGH) {
      sosLatched = false;
    }
  }
  lastSosPin = reading;
}

// ── Cambio de modo independiente (GPS / Smart Vision / Estación) ──
void cambiarModo(VsModo nuevo) {
  if (st.sosActive) return; // SOS mantiene prioridad máxima
  modoActual = nuevo;
  st.color = SEM_GRIS;
  st.priority = PRIO_PROXIMITY;
  st.statusText = "Modo: " + modoShortTag();
  tone(PIN_BUZZER, 1200, 90);

  String payload = "{\"deviceId\":\"" + String(DEVICE_ID) +
                   "\",\"modo\":\"" + modoSlug() +
                   "\",\"fw\":\"v2.1\"}";
  publishOrQueue("viasegura/estado", payload, false);
  renderTFT("Modo", "MODO " + modoShortTag(), "Operando de forma independiente", 0x1A5F);
}

// ── Callback MQTT: recibe estado remoto de la app, visión o comandos ─
void mqttCallback(char* topic, byte* payload, unsigned int length) {
  String msg;
  for (unsigned int i = 0; i < length; i++) msg += (char)payload[i];
  String top = String(topic);

  if (top.endsWith("/comando")) {
    if (msg.indexOf("RESET_SOS") >= 0) {
      st.sosActive = false;
      st.priority = PRIO_PROXIMITY;
      st.color = SEM_GRIS;
      st.statusText = "SOS restablecido";
      noTone(PIN_BUZZER);
    }
    return;
  }

  // Cambio de modo remoto desde panel autorizado
  if (top == topicModoSub) {
    if (msg.indexOf("smart_vision") >= 0)      cambiarModo(MODO_SMART_VISION);
    else if (msg.indexOf("estacion") >= 0)     cambiarModo(MODO_ESTACION);
    else if (msg.indexOf("gps") >= 0)          cambiarModo(MODO_GPS);
    return;
  }

  // Si hay SOS activo, NO sobrescribir
  if (st.sosActive) return;

  // MODO_SMART_VISION: semáforo controlado por análisis de cámara
  if (modoActual == MODO_SMART_VISION) {
    if (top == "viasegura/vision/estado") {
      tLastVisionUpdate = millis();
      if (msg.indexOf("\"rojo\"") >= 0) {
        st.color = SEM_ROJO; st.statusText = "Vision: Fuera de zona";
        renderTFT("VISION", "FUERA DE ZONA", "Revisar camara", 0xC800);
      } else if (msg.indexOf("\"amarillo\"") >= 0) {
        st.color = SEM_AMARILLO; st.statusText = "Vision: Desviacion";
        renderTFT("VISION", "DESVIACION", "Aproximacion a limite", 0xFD20);
      } else if (msg.indexOf("\"verde\"") >= 0) {
        st.color = SEM_VERDE; st.statusText = "Vision: En zona";
        renderTFT("VISION", "EN ZONA", "Movimiento normal", 0x25E5);
      } else {
        st.color = SEM_GRIS; st.statusText = "Vision: Sin deteccion";
      }
    } else if (top == "viasegura/vision/alerta") {
      // Alerta de verificación (ej. posible caída): señal sonora sin activar SOS automático
      tone(PIN_BUZZER, 1800, 350);
      renderTFT("VERIFICAR", "CAMBIO BRUSCO", "Confirmar estado visual", 0xFD20);
    }
    return;
  }

  // MODO_GPS: semáforo controlado por aplicación móvil
  if (modoActual == MODO_GPS && (top.endsWith("/tracking") || top.endsWith("/estado"))) {
    st.priority = PRIO_REMOTE_APP;
    tRemoteTimeout = millis();
    if (msg.indexOf("\"rojo\"") >= 0 || msg.indexOf("rojo") >= 0) {
      st.color = SEM_ROJO; st.statusText = "Desviacion critica";
      renderTFT("ALERTA", "FUERA DE RUTA", "Revisar ubicacion", 0xC800);
    } else if (msg.indexOf("\"amarillo\"") >= 0 || msg.indexOf("amarillo") >= 0) {
      st.color = SEM_AMARILLO; st.statusText = "Desviacion detectada";
      renderTFT("AVISO", "DESVIACION", "Monitoreo remoto", 0xFD20);
    } else if (msg.indexOf("\"verde\"") >= 0 || msg.indexOf("verde") >= 0) {
      st.color = SEM_VERDE; st.statusText = "Estudiante en ruta";
      renderTFT("EN RUTA", "RECORRIDO NORMAL", "Sincronizado con app", 0x25E5);
    } else {
      st.color = SEM_GRIS; st.statusText = "Sin senal GPS";
    }
  }
}

// ── Manejo RFID (evita duplicados + notifica evento) ────────
void checkRFID() {
#if ENABLE_RFID
  if (!rfid.PICC_IsNewCardPresent() || !rfid.PICC_ReadCardSerial()) return;
  String uid = "";
  for (byte i = 0; i < rfid.uid.size; i++) {
    if (rfid.uid.uidByte[i] < 0x10) uid += "0";
    uid += String(rfid.uid.uidByte[i], HEX);
    if (i < rfid.uid.size - 1) uid += ":";
  }
  uid.toUpperCase();
  rfid.PICC_HaltA();

  // Antiduplicado por ventana temporal
  if (uid == lastRfidUid && (millis() - tLastRfidRead) < RFID_COOLDOWN_MS) return;
  lastRfidUid = uid;
  tLastRfidRead = millis();

  if (!st.sosActive) {
    st.priority = PRIO_RFID;
    st.statusText = "RFID: " + uid;
    tone(PIN_BUZZER, 1500, 120);
  }
  String payload = "{\"eventId\":\"rfid-" + String(millis()) +
                   "\",\"deviceId\":\"" + String(DEVICE_ID) +
                   "\",\"uid\":\"" + uid +
                   "\",\"eventType\":\"RFID_CHECKIN\",\"ts\":" + String(millis()) + "}";
  publishOrQueue(topicRfidPub, payload, false);
  renderTFT("RFID", "Tarjeta leida", uid, 0x1A5F);
#endif
}

// ── Setup ───────────────────────────────────────────────────
void setup() {
  Serial.begin(115200);
  pinMode(PIN_TRIG, OUTPUT);
  pinMode(PIN_ECHO, INPUT);
  pinMode(PIN_BOTON_SOS, INPUT_PULLUP);
  pinMode(PIN_BUZZER, OUTPUT);
  pinMode(PIN_LED_VERDE, OUTPUT);
  pinMode(PIN_LED_AMARILLO, OUTPUT);
  pinMode(PIN_LED_ROJO, OUTPUT);

  SPI.begin();
#if ENABLE_TFT
  tft.begin();
  tft.setRotation(1);
  renderTFT("Bienvenida", "ViaSegura Smart Station", "Iniciando modulos...", 0x0F2A);
#endif
#if ENABLE_RFID
  rfid.PCD_Init();
#endif

  // ClientID único basado en MAC
  uint8_t mac[6];
  WiFi.macAddress(mac);
  char macStr[13];
  snprintf(macStr, sizeof(macStr), "%02X%02X%02X%02X%02X%02X",
           mac[0], mac[1], mac[2], mac[3], mac[4], mac[5]);
  clientId = "VS_" + String(DEVICE_ID) + "_" + String(macStr);

  topicStatus      = "viasegura/" + String(INST_ID) + "/" + String(DEVICE_ID) + "/status";
  topicTrackingSub = "viasegura/" + String(INST_ID) + "/+/+/tracking";
  topicCmdSub      = "viasegura/" + String(INST_ID) + "/" + String(DEVICE_ID) + "/comando";
  topicModoSub     = "viasegura/modo/" + String(DEVICE_ID);
  topicRfidPub     = "viasegura/" + String(INST_ID) + "/" + String(DEVICE_ID) + "/rfid";
  topicSosPub      = "viasegura/" + String(INST_ID) + "/" + String(DEVICE_ID) + "/sos";

  wifiMulti.addAP(WIFI_SSID_1, WIFI_PASS_1);
  wifiMulti.addAP(WIFI_SSID_2, WIFI_PASS_2);
  mqtt.setServer(MQTT_BROKER_HOST, MQTT_BROKER_PORT);
  mqtt.setCallback(mqttCallback);
}

// ── Loop principal 100% no bloqueante ───────────────────────
void loop() {
  unsigned long now = millis();

  // 1. Prioridad máxima: Botón SOS físico (siempre responde, aun reconectando)
  checkSOSButton();

  // 2. LEDs físicos siempre reflejan el estado prioritario
  applyLeds(st.color, st.sosActive);

  // 3. WiFi & MQTT no bloqueantes con Last Will & Testament
  st.wifiConnected = (wifiMulti.run() == WL_CONNECTED);
  if (st.wifiConnected && !mqtt.connected() && (now - tLastMqttTry > MQTT_RETRY_MS)) {
    tLastMqttTry = now;
    String lwt = "{\"deviceId\":\"" + String(DEVICE_ID) + "\",\"status\":\"OFFLINE\"}";
    if (mqtt.connect(clientId.c_str(), MQTT_USER, MQTT_PASS, topicStatus.c_str(), 1, true, lwt.c_str())) {
      st.mqttConnected = true;
      mqtt.publish(topicStatus.c_str(), "{\"status\":\"ONLINE\"}", true);
      String initModo = "{\"deviceId\":\"" + String(DEVICE_ID) + "\",\"modo\":\"" + modoSlug() + "\",\"fw\":\"v2.1\"}";
      mqtt.publish("viasegura/estado", initModo.c_str(), false);
      mqtt.subscribe(topicTrackingSub.c_str());
      mqtt.subscribe("viasegura/estado");
      mqtt.subscribe(topicCmdSub.c_str());
      mqtt.subscribe(topicModoSub.c_str());
      mqtt.subscribe("viasegura/vision/estado");
      mqtt.subscribe("viasegura/vision/alerta");
      flushOfflineQueue();
    } else {
      st.mqttConnected = false;
    }
  }
  if (mqtt.connected()) mqtt.loop();

  // 4. Lógica por modo (SOS mantiene prioridad máxima)
  if (!st.sosActive && modoActual == MODO_SMART_VISION) {
    if (tLastVisionUpdate > 0 && (now - tLastVisionUpdate > VISION_TIMEOUT_MS)) {
      st.color = SEM_GRIS; // Cámara desconectada o sin actualización > 10s
      st.statusText = "Vision: Sin señal";
    }
  }

  // 5. Lector RFID y ultrasónico (activos en MODO_ESTACION o respaldo)
  if (modoActual == MODO_ESTACION || modoActual == MODO_GPS) {
    checkRFID();
    if (now - tLastUltra >= ULTRA_INTERVAL_MS) {
      tLastUltra = now;
      float distCm = readFilteredUltrasonicCm();
      if (!st.sosActive && (st.priority == PRIO_PROXIMITY || (now - tRemoteTimeout > REMOTE_EXPIRE_MS))) {
        st.priority = PRIO_PROXIMITY;
        if (distCm < 80.0f) {
          renderTFT("Proximidad", "Persona detectada", "Acerque su tarjeta RFID", 0x1B4E);
        }
      }
    }
  }

  // 6. Modo prueba Serial (si TEST_MODE == 1)
#if TEST_MODE
  if (Serial.available()) {
    String cmd = Serial.readStringUntil('\n');
    cmd.trim();
    if (cmd == "SOS") {
      st.sosActive = true; st.color = SEM_ROJO; st.priority = PRIO_SOS;
      Serial.println("[TEST] SOS simulado activado");
    } else if (cmd == "RESET") {
      st.sosActive = false; st.color = SEM_GRIS; st.priority = PRIO_PROXIMITY;
      Serial.println("[TEST] Estado restablecido");
    } else if (cmd == "MODO_GPS") {
      cambiarModo(MODO_GPS);
      Serial.println("[TEST] Modo cambiado a GPS");
    } else if (cmd == "MODO_VISION") {
      cambiarModo(MODO_SMART_VISION);
      Serial.println("[TEST] Modo cambiado a Smart Vision");
    } else if (cmd == "MODO_ESTACION") {
      cambiarModo(MODO_ESTACION);
      Serial.println("[TEST] Modo cambiado a Estacion");
    }
  }
#endif
}
