# Kcalor-IA — Bot de WhatsApp para análisis nutricional por foto + PDF

> Envía una foto de tu comida por WhatsApp y recibe un informe claro con calorías, macros, puntuación de la comida, consejos y un PDF bonito para guardarlo. Sin apps raras ni tablas interminables.

---

## 🧭 Tabla de contenido

- [Qué hace](#-qué-hace)
- [Cómo funciona](#-cómo-funciona)
- [Capturas (opcional)](#-capturas-opcional)
- [Stack](#-stack)
- [Requisitos](#-requisitos)
- [Instalación](#-instalación)
- [Variables de entorno](#-variables-de-entorno)
- [Estructura del proyecto](#-estructura-del-proyecto)
- [Uso](#-uso)
- [Comandos disponibles](#-comandos-disponibles)
- [Salidas y PDFs](#-salidas-y-pdfs)
- [Cómo se calcula la puntuación](#-cómo-se-calcula-la-puntuación)


---

## ✨ Qué hace

- Recibe por WhatsApp una **foto de tu comida** (y, si quieres, un texto con gramos y método de cocción).
- **Analiza** la imagen y genera:
  - Calorías estimadas y macros (proteína, carbohidratos, grasas, fibra).
  - **Puntuación de calidad** (0–100) según objetivo calórico, reparto de macros y fibra.
  - **Gráfica de barras** de macros y **tabla** de ingredientes/cantidades.
  - **Consejos** simples para mejorar.
- Guarda el registro y te devuelve un **PDF** con todo lo anterior.

---

## 🧠 Cómo funciona

1. En WhatsApp, envías `!comida`.
2. Mandas la **foto**. Si quieres, añades detalles (gramos/método).
3. El bot usa un **modelo de visión** para interpretar la imagen y tu texto.
4. Calcula macros, **puntuación**, guarda el registro y te envía el **PDF**.

> El bot está pensado para que **no tengas que pesar todo** ni instalar apps extra. Información útil, sin fricción.

---

## 📸 Capturas (opcional)

Coloca tus imágenes en `docs/` y referencia aquí:

- **Vista WhatsApp**  
  `![Demo WhatsApp](docs/demo-whatsapp.png)`

- **Ejemplo de PDF**  
  `![PDF Ejemplo](docs/demo-pdf.png)`

---

## 🛠 Stack

- **Node.js 18+**
- `whatsapp-web.js` (cliente de WhatsApp Web con Puppeteer)
- `pdfkit` (generación de PDF)
- `qrcode-terminal` (QR en consola para vincular WhatsApp)
- **OpenAI** (modelo de visión) — configurable con `.env`

---

## 📦 Requisitos

- Node.js **18 o superior**
- Cuenta de **WhatsApp** (para vincular como bot)
- **API key** de OpenAI (o proveedor compatible con el endpoint de chat/vision)
- Entorno con Chrome/Chromium (lo gestiona `whatsapp-web.js` vía Puppeteer)

---

## ⚙️ Instalación

```bash
git clone https://github.com/tu-usuario/kcalor-ia.git
cd kcalor-ia

# crea package.json y dependencias
npm init -y
npm install whatsapp-web.js qrcode-terminal pdfkit dotenv

# (opcional) si vas a ejecutar con Node <18, añade:
# npm install node-fetch@2

# crea carpeta de datos
mkdir -p data
```
## ⚙️ Variables de entorno

```env
OPENAI_API_KEY=tu_clave
OPENAI_MODEL_VISION=gpt-4o
```
## 🗂 Estructura del proyecto
```bash
kcalor-ia/
├─ index.js
├─ package.json
├─ .env                      # variables de entorno (privado)
├─ data/                     # registros y PDFs generados
└─ .wwebjs_nutri/            # sesión de WhatsApp (se crea al iniciar)
                    
```
## ▶️ Uso
Inicia el bot:
```bash
node index.js
```
En consola verás un QR. Escanéalo con la cuenta de WhatsApp que actuará como bot.

Desde otro número (usuario), envía los comandos al bot:

```bash
!ayuda
!comida
!comida editar
!comida ver
!comida borrar <n>
!resumen hoy
!resumen semana
```
## ⌨️ Comandos disponibles

- **!ayuda**  
  Muestra un resumen de comandos.

- **!comida**  
  Inicia flujo: envías foto y (opcional) texto con gramos y método.

- **!comida editar**  
  Reanaliza la última comida registrada añadiendo o corrigiendo detalles.

- **!comida ver**  
  Lista las comidas registradas hoy.

- **!comida borrar <n>**  
  Borra la comida *n* (según el orden de `!comida ver`).

- **!resumen hoy**  
  Total de kcal del día + barra de progreso respecto al objetivo diario.

- **!resumen semana**  
  Resumen calórico de los últimos 7 días.

---

## 🧾 Salidas y PDFs

El PDF incluye:

- Cabecera con marca **KcalorIA** y fecha/hora
- Título de la comida
- Chips con métricas (kcal, P/C/G, puntuación)
- Gráfica de barras de macros (% y gramos)
- Tabla: alimento, cantidad, método, kcal, P/C/G
- Recomendaciones (si las hay)

Se guarda en `data/` con nombre:

```text
<chatId>_comida_<timestamp>.pdf
```
## ⚖️ Cómo se calcula la puntuación

Penaliza, entre otros:

- Desviación >15% vs. objetivo por comida (⅓ del objetivo diario; por defecto 2000/3)
- Proteína por comida insuficiente (≈ peso_kg * 0.26)
- Grasa fuera de rango: >40% o <15% del total calórico de la comida
- Fibra baja (<6 g)

Si no hay objetivo calórico en el perfil del usuario, se asume **2000 kcal** diarias.
