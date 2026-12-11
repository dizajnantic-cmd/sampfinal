# MKRP Voice – Render backend (v2.0.0)

Овој пакет е посебниот Node.js backend и веб-страницата за Render. Не е SA-MP сервер и не треба да се поставува во Br9lo game root.

## Што е сменето

- Backend слуша на `0.0.0.0` и го користи `process.env.PORT` (fallback 10000 само за локално тестирање).
- Нема читање на `scriptfiles/korisnici`, `.ini` акаунти, лозинки или `udb_hash`.
- Game server комуницира преку HTTPS API со `Authorization: Bearer` токен.
- Heartbeat прифаќа серверски snapshot со PlayerID, Nickname, online/login, Level, OrganizationID, mute/voice-mute, X/Y/Z, Interior и VirtualWorld.
- Секој heartbeat има server ID, instance ID, sequence и timestamp; се одбиваат невалидни, повторени и застарени барања.
- Ако heartbeat не пристигнува во рок од 6 секунди, online играчите и Voice сесиите се поништуваат.
- Login е само со еднократен 8-цифрен код издаден од GameMode. Веб-страницата не испраќа MKRP лозинка.
- Сесиите се краткотрајни; WebSocket signaling проверува online/login/mute и каналните правила.
- Локално радио: 20 SA-MP units, ист Interior и VirtualWorld.
- Организациско радио: ист ненулти Organization ID.
- Хибриден режим: локално + најмногу 30 приватни Nickname контакти.
- WebRTC бара echo cancellation, noise suppression и auto gain control во browser.
- TURN credentials се генерираат краткотрајно ако се конфигурира `TURN_URLS` и `TURN_SHARED_SECRET`.

## Render deployment

1. Во GitHub repository за Render постави ја содржината на оваа папка (не ја поставувај `node_modules/`).
2. Render: **New → Web Service**, избери го repository-то.
3. Runtime: **Node**.
4. Build command: `npm ci`.
5. Start command: `npm start`.
6. Health check path: `/healthz`.
7. Додај ги Environment Variables од листата подолу.
8. Deploy. Render автоматски ја доделува променливата `PORT`; не внесувај таа вредност рачно.

Ако користиш `render.yaml`, Render ќе ги пополни неповолните default вредности; `VOICE_SERVER_TOKEN` мора рачно да се внесе од приватниот Br9lo token file.

## Environment Variables

| Variable | Required | Value |
|---|---:|---|
| `VOICE_SERVER_TOKEN` | Да | Истиот таен токен од `scriptfiles/mkrp_voice/server_token.txt` на Br9lo; минимум 32 bytes. |
| `SERVER_ID` | Да | `mkrp-br9lo-8424` |
| `HOST` | Препорачано | `0.0.0.0` |
| `NODE_ENV` | Да | `production` |
| `TRUST_PROXY` | Да | `true` (Render TLS proxy) |
| `REQUIRE_HTTPS` | Да | `true` |
| `VOICE_RADIUS` | Не | `20` |
| `ONLINE_STALE_MS` | Не | `6000` |
| `SESSION_TTL_SECONDS` | Не | `3600` |
| `STUN_URLS` | Не | `stun:stun.l.google.com:19302` |
| `TURN_URLS` | По потреба | TURN UDP/TCP URL-и од твој coturn провајдер. |
| `TURN_SHARED_SECRET` | По потреба | Coturn REST shared secret; не е исто со `VOICE_SERVER_TOKEN`. |
| `TURN_CREDENTIAL_TTL_SECONDS` | Не | `3600` |

**Не го внесувај `VOICE_SERVER_TOKEN` во GitHub, frontend JavaScript, README или јавни commit-и.** Внеси го само во Render Environment и во приватниот token file на Br9lo.

## API endpoints

- `GET /healthz` – health check.
- `GET /api/status` – bridge freshness и online count.
- `POST /api/server/heartbeat` – HTTPS + Bearer token; серверски snapshot.
- `POST /api/server/auth-code` – HTTPS + Bearer token; регистрира еднократен код издаден во игра.
- `POST /api/login` – Nickname + еднократен код; лозинка не се прифаќа.
- `POST /api/logout` – поништување сесија.
- `GET /ws` – WebSocket signaling за WebRTC.

## Важна интеграциска зависност

Овој backend е подготвен да ги прима новите API повици, но не може да добие играчи додека Br9lo GameMode не биде компајлиран со соодветниот HTTPS bridge. Во Linux серверскиот пакет што го достави нема `mkrp.pwn`, а оригиналната Pawn архива содржи само Windows `pawncc.exe`. Исто така, Linux HTTPS plugin binary мора да биде присутен и да се вчита од SA-MP. Не стартувај production voice додека bridge plugin-от не се вчита и heartbeat не се појави во `/api/status`.

## TURN / NAT

STUN сам по себе не гарантира peer-to-peer врска за секој NAT/firewall. За стабилни врски низ строги NAT мрежи конфигурирај coturn или друг TURN провајдер, внеси `TURN_URLS` и `TURN_SHARED_SECRET`. Backend издава краткотрајни TURN credentials; shared secret не се испраќа до browser.

## Локални проверки

```bash
npm ci
npm run check
npm test
npm start
```

`npm test` проверува health, API token, heartbeat schema/sequence, еднократен login code, WebSocket welcome, mute/offline ограничувања и отстранување на stale играчи. Овие се backend automated tests; не се доказ за live Br9lo, Render или real-time WebRTC audio тест.
