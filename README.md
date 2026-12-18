# BSK Motorcycle Team — API Backend

Backend principal del ecosistema **BSK Motorcycle Team** (`https://api.bskmt.com`), construido con **NestJS 12**, **Express 5**, **Rspack 2** y **MongoDB Atlas / Mongoose 9**, desplegado en **Vercel (Node.js 24.x)** detrás de Cloudflare.

## Stack Técnico

| Capa | Tecnología | Versión |
| --- | --- | --- |
| Runtime | Node.js ESM (`"type": "module"`) | `24.x` |
| Framework & HTTP | `@nestjs/*`, `express` | `12.7.x`, `5.3.x` |
| Bundler | `@nestjs/cli` + `@rspack/core` | `12.0.x`, `2.3.x` |
| Autenticación | `better-auth` + `@better-auth/passkey` + 2FA (TOTP/Backup) | `1.7.31` |
| Base de datos | `mongodb` + `mongoose` + `@nestjs/mongoose` | `7.10.x`, `9.13.x`, `12.0.x` |
| Integraciones | Bird (`@messagebird/sdk`), Cloudinary, Alegra, Verifik, Bold, Mapbox, Cloudflare KV / Edge Gateway | Actualizadas y auditadas (`0` vulnerabilidades) |
| Calidad y Tests | TypeScript `6.0.x`, ESLint `10.17.x`, Jest `30.5.x`, Prettier `3.10.x` | — |

## Seguridad y Arquitectura

- **Cabeceras de seguridad:** configuradas de forma nativa mediante `app.useSecurityHeaders(...)` de NestJS 12 en `src/bootstrap/security.ts` (CSP estricta, COOP/COEP/CORP, HSTS, `X-Frame-Options: DENY`).
- **Aislamiento de origen:** verificación en tiempo constante de `x-bskmt-origin-secret` / `x-cf-origin-secret` y normalización de IP verificada (`x-bskmt-client-ip`) antes de Better Auth y rate limiting (`CloudflareThrottlerGuard`).
- **Autenticación y sesiones:** Better Auth montado antes de los body parsers de Express en `/api/auth/*`, con cookies cross-subdomain (`.bskmt.com`), Passkeys/WebAuthn, 2FA TOTP cifrado y `SessionGuard` global fail-closed (rutas públicas marcadas explícitamente con `@Public()`).
- **CSRF y CORS:** doble validación CSRF (`x-csrf-token` + cookie firmada) y lista blanca estricta de orígenes HTTPS en producción.
- **Observabilidad y redacción PII:** `@nestjs/observe` con redacción automática de documentos, teléfonos, correos, placas y secretos de proveedores.
- **Respuesta a incidentes:** consultar [SECURITY.md](./SECURITY.md).

## Módulos Principales

`Auth`, `Users`, `Profile`, `Panel`, `B2B`, `Events`, `Payments`, `Membership` (+ expiración), `Notifications`, `ARPHA`, `Shop`, `Admin`, `Settings`, `Bird`, `Contact`, `Alegra`, `Inventory`, `Garage`, `Gestion`, `Cloudinary`, `Tickets`, `Mapbox`, `Telemetry`, `KV` y `SecurityAudit`.

## Configuración Local

1. Copiar `.env.example` a `.env` y completar las credenciales requeridas (nunca commitear `.env`).
2. Instalar dependencias:

```bash
npm install
```

3. Comandos principales:

```bash
# Desarrollo con recarga automática
npm run start:dev

# Compilación de producción (Rspack -> dist/)
npm run build

# Lint (ESLint 10 + TypeScript-ESLint type-checked)
npm run lint

# Pruebas unitarias (Jest 30 ESM)
npm test

# Auditoría de seguridad (objetivo: 0 vulnerabilidades)
npm audit --audit-level=low
```

## Despliegue en Producción (Vercel)

El proyecto se despliega en Vercel (`api.bskmt.com`) mediante `vercel.json` y el entrypoint `api/index.js` que carga el bundle compilado `dist/main.js` (`functions["api/index.js"].includeFiles = "dist/**"`). Los crons programados de membresías, eventos, tienda, facturación Alegra e inventario están declarados en `vercel.json` y autenticados con `CRON_SECRET`.

## Notas de Compatibilidad de Dependencias

- **TypeScript `6.0.3`**: retenido frente a TypeScript 7.x por compatibilidad con `typescript-eslint@8.x` y `ts-loader@9.x`.
- **`@types/node` `24.x`**: alineado con `"engines": { "node": "24.x" }` y el runtime de producción en Vercel.
