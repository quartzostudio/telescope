# 🔭 telescope

A web server that takes screenshots of web pages. Useful for dynamic Open Graph images.

## Install

1. Clone this repository
2. `yarn start`

## Start server

```
yarn start
```

The server will start running on port 3000.

## Screenshot

Generate screenshots by passing the parameters to the endpoint:

| Parameter | Description | Default Value |
|-----------|-------------|---------------|
| `url`     | Website to take screenshot of (needs protocol e.g. `https://`) | **Required** |
| `width`   | Image width, 100 to 3840 | `1280` |
| `height`  | Image height, 100 to 3840 | `800` |
| `dpi`     | Device pixel ratio, 1 to 3 (integers only) | `1` |

### Example
```
http://localhost:3000?url=https://quartzo.studio&width=1280&height=640&dpi=2
```

Screenshots are cached for 10 minutes. A page gets 15 seconds to go quiet; one that never does (analytics, long polling) is captured as it stands.

### Errors

| Status | When |
|--------|------|
| `400` | `url` is missing, not a URL, or not `http(s)` |
| `403` | The host resolves to a private or internal address, or isn't in `ALLOWED_HOSTS` |
| `502` | The host doesn't resolve, or the page fails to load (bad certificate, refused connection) |
| `503` | Too many requests are waiting |
| `504` | The capture took over 45 seconds; Chrome is restarted |

## How it runs

One Chrome serves every request, and each request gets its own browser context, closed whatever happens. At most `MAX_CONCURRENT` pages render at once; requests for the same image at the same time share one render. Every request a page makes (redirects, images, scripts, frames) is checked too, so nothing internal to the server can end up in a screenshot.

| Environment | Description | Default |
|-------------|-------------|---------|
| `PORT` | Port to listen on | `3000` |
| `MAX_CONCURRENT` | Pages rendered at once | `2` |
| `ALLOWED_HOSTS` | Comma-separated hosts to allow, subdomains included (e.g. `quartzo.studio,bukvalno.com`) | Any public host |

`GET /healthz` answers `{"ok":true}` for health checks.

#### Result
![image](https://github.com/user-attachments/assets/7be06d2d-9c0c-4dd8-8ae2-d9b648b77f9d)


