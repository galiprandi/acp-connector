# Command UI · review document (temporary)

Documento de revisión pre-implementación. Cada comando con todos sus
estados renderizados como se verían en Telegram. Datos reales de `devin acp`.
Los `[ ]` representan botones inline. Borrar este archivo después de la revisión.

---

## 1. `/settings` · menú principal

### Interactivo (Telegram/Discord)

> ⚙️ Config · tap to edit
>
> `[ 🧠 Model · SWE-2.1 ]`
> `[ 🧭 Mode · Code ]`
> `[ 💭 Thinking · Medium ]`
> `[ ⚡ Speed · Standard ]`

### Texto fallback

> ⚙️ Config
>
> 🧠 `model` · SWE-2.1
> 🧭 `mode` · Code
> 💭 `thought_level` · Medium
> ⚡ `speed` · Standard
>
> _values:_ /settings model
> _set:_ /settings model 2

### Agente sin configOptions (dsh no tiene modes, algún agente pelado)

> ⚙️ No config options reported by the agent

---

## 2. `/settings model` · picker grande (122 opciones)

La representación depende exclusivamente de la cantidad de opciones a
mostrar: > 6 texto, ≤ 6 botones. Sin filtro son 122 · texto. Un filtro que
deja ≤ 6 resultados · botones.

### Sin filtro

> 🧠 Models (122)
>
> 1. Adaptive
> 2. SWE-2.1 ✓
> 3. SWE-2
> 4. SWE-2 Flash
> 5. Claude Fable 5.2
> 6. Claude Opus 5.5
> 7. GPT-6.2 Astra
> 8. GPT-6 Astra
> 9. GPT-6 Sol
> 10. GPT-6 Luna
> 11. Gemini 4 Carbon
> 12. Kimi K3.1 Pro
> … (rows 13-122, full names, second message)
>
> _filter:_ /settings model gpt
> _set:_ /settings model 2

### Con filtro `/settings model swe`

> 🧠 Models "swe" (29)
>
> 1. SWE-2.1 ✓
> 2. SWE-2
> 3. SWE-2 Flash
> 4. SWE-1.7
> 5. SWE-1.6
> 6. Fusion (Claude Opus 5.5 Medium + SWE-2 Medium)
> 7. Fusion (Claude Opus 5.5 Medium + SWE-2.1 Medium)
> … (all 29 rows)
>
> _filter:_ /settings model gpt
> _set:_ /settings model 2

### Semántica del filtro (general de `/settings <id> <valor>`)

- `/settings model muse` · 1 solo match (Muse Wonder) · **se aplica directo**
- `/settings model kimi` · varios matches · lista resultados (botones si ≤ 6, texto si > 6)
- `/settings model 4` · N siempre aplica contra la última lista mostrada
- TAP en botón siempre aplica

Ejemplo de filtro con 1 match:

> 🧠 model → Muse Wonder

Ejemplo de filtro con ≤ 6 matches · botones:

> 🧠 Models "swe-" (5) · tap to select
>
> `[ SWE-2.1 ✓ ]`
> `[ SWE-2 ]`
> `[ SWE-2 Flash ]`
> `[ SWE-1.7 ]`
> `[ SWE-1.6 ]`

### Filtro sin resultados `/settings model xyzzy`

> ❌ No match "xyzzy" · 122 options, try another filter

### Número fuera de rango `/settings model 7` (con 5 en lista)

> ❌ No option #7 · 5 in the last list

### Set exitoso `/settings model 2` o `/settings model claude-opus-5-5-medium`

> 🧠 model → Claude Opus 5.5

### Set con error del agente

> ❌ Failed to set model · session/set_config_option rejected

---

## 3. `/settings thought_level` · picker chico (5 opciones)

### Interactivo

> 💭 Thinking · tap to select
>
> `[ Low ]`
> `[ Medium ✓ ]`
> `[ High ]`
> `[ XHigh ]`
> `[ Max ]`

Al tocar, el mensaje se edita a:

> 💭 thinking → High

### Texto fallback

> 💭 Thinking (5)
>
> 1. Low
> 2. Medium ✓
> 3. High
> 4. XHigh
> 5. Max
>
> _set:_ /settings `thought_level` 3

---

## 4. `/settings mode` · picker chico (5 opciones)

### Interactivo

> 🧭 Mode · tap to select
>
> `[ Code ✓ ]`
> `[ Smart ]`
> `[ Ask ]`
> `[ Plan ]`
> `[ Bypass Permissions ]`

### Texto fallback

> 🧭 Mode (5)
>
> 1. Code ✓
> 2. Smart
> 3. Ask
> 4. Plan
> 5. Bypass Permissions
>
> _set:_ /settings mode 4

---

## 5. `/settings speed` · picker mínimo (2 opciones)

### Interactivo

> ⚡ Speed · tap to select
>
> `[ Standard ✓ ]`
> `[ Ultrafast ]`

### Texto fallback

> ⚡ Speed (2)
>
> 1. Standard ✓
> 2. Ultrafast
>
> _set:_ /settings speed 2

---

## 6. `/jobs` · menú

### Interactivo (≤ 6 jobs)

> ⏰ Jobs · tap to manage
>
> `[ backup · daily 03:00 ]`
> `[ night-watch · Sat 09:00 ⏸ ]`
> `[ standup · weekdays 09:00 ]`

### Texto fallback (también > 6 jobs)

> ⏰ Jobs (3)
>
> 1. 👤 backup · daily 03:00
> 2. 🤖 night-watch · Sat 09:00 ⏸
> 3. 👤 standup · weekdays 09:00
>
> _open:_ /jobs 1
> _add:_ /jobs add in 20m …

### Vacío

> ⏰ No jobs · /jobs add in 20m check the oven

---

## 7. `/jobs` · detalle (drill-down)

### Job enabled

> ⏰ backup
> ⚙️ daily 03:00
> ▶️ enabled
> 📅 next Sat 03:00
> 📄 "dump postgres and upload to drive"
>
> `[ ⚡ Run now ] [ ⏸️ Pause ]`
> `[ 🗑 Delete ] [ ◀ Back ]`

### Job pausado

> ⏰ night-watch 🤖
> ⚙️ Sat 09:00
> ⏸️ paused
> 📄 "check the pods and report status"
>
> `[ ⚡ Run now ] [ ▶️ Resume ]`
> `[ 🗑 Delete ] [ ◀ Back ]`

### Delete pide segundo tap

> ⏰ backup
> Delete this job?
>
> `[ 🗑 Yes, delete ] [ ◀ Back ]`

### Detalle como texto (`/jobs 1` o fallback)

> ⏰ backup
> ⚙️ daily 03:00
> ▶️ enabled
> 📅 next Sat 03:00
> 📄 "dump postgres and upload to drive"
>
> _run:_ /jobs run backup
> _pause:_ /jobs toggle backup
> _delete:_ /jobs rm backup

### Job inexistente

> ❌ Job "foo" not found · /jobs to list

---

## 8. `/jobs` · acciones

### Run

> ⏰ Running backup…

### Pause

> ⏰ backup · paused

### Resume

> ⏰ backup · resumed

### Delete confirmado

> ⏰ backup · deleted

### Add once

> ⏰ Job a1b2c3 · today 22:41
> "check the oven"

### Add manual

> ⏰ Job deploy-check · manual
> "verify the deploy and report"

### Add error de parseo

> ❌ Can't parse the schedule · try `in 20m`, `every 1h`, `friday 9am`, cron, or `manual`

### Add manual sin nombre

> ❌ Manual jobs need a name · /jobs add `as <name> manual <prompt>`

---

## 9. `/sessions`

### Lista

> 💬 Sessions (3)
>
> 1. Auditoría de comandos y respuestas d… ✓ · now
> 2. Análisis crítico y plan de trabajo… · 3h ago
> 3. Saludo de Germán por Telegram · 6d ago
>
> _new:_ /sessions new
> _switch:_ /sessions 2

(títulos truncados a 32 chars · open question §10.3 de la spec)

### Vacía

> 💬 No sessions · /sessions new starts one

### New

> 💬 New session · prairie-pear

### Switch

> 💬 Switched · magenta-noise

### Delete

> 💬 Deleted · 8f3a2b1c

### Errores

> ❌ No session #9 · 3 in the last list

> ❌ List expired · run /sessions first

> ❌ Cannot delete the active session · /sessions new first

### Busy

> ❌ Cannot switch session while busy · /stop first

---

## 10. `/queue`

### Con items

> 📥 Queue (2)
>
> 1. revisa el deploy de coolify y avisame…
> 2. mirá el log del pod y decime si hay…
>
> _rm:_ /queue rm 1
> _clear:_ /queue clear

(prompts truncados a 40 chars · son preview, no dato de selección)

### Vacía

> 📥 Queue empty

### rm

> 📥 Cancelled #1 · revisa el deploy de…

### clear

> 📥 Cleared · 2 prompts

### clear vacía

> 📥 Queue already empty

---

## 11. `/status`

### Idle

> 📊 acp-connector v0.12.0 · up 3h 42m
> 🟢 idle · queue 0 · last turn 5m ago
> 🧠 SWE-2.1 · 🧭 Code · 💭 medium
> 🤖 Devin Agent 3000.16.16 · ACP v1
> 💾 heap 84MB / rss 210MB · restarts 0
> 💬 Auditoría de comandos y respuestas… · active now
> 📡 telegram ok
> ⏰ 3 jobs · 🌐 2 peers

### Busy

> 📊 acp-connector v0.12.0 · up 3h 42m
> 🔴 busy 4m · queue 2
> 🧠 SWE-2.1 · 🧭 Code · 💭 medium
> …

### Busy con cancel pendiente

> 🔴 busy 12m · cancel pending 2m · queue 1

### Con error reciente

> ⚠️ last error: prompt timeout after 90s (5m ago)

### Transport degradado

> 📡 telegram degraded (network · 409 Conflict, 3m ago)

---

## 12. `/time`

### Con timezone configurada

> 🕐 Fri Dec 4, 10:16 AM (UTC-3)
> Host · `America/Argentina/Buenos_Aires`
> Config · `America/Argentina/Buenos_Aires`
> UTC · 1:16 PM

### Sin timezone configurada

> 🕐 Fri Dec 4, 10:16 AM (UTC-3)
> Host · `America/Argentina/Buenos_Aires`
> Config · not set · absolute times rejected
> UTC · 1:16 PM

---

## 13. `/stop`

### Busy

Los estados transitorios usan la UI de draft/thinking nativa de Telegram
(no un mensaje): `⏳ Stop requested…` se muestra como draft/pensamiento
mientras el agente cancela. La resolución sí es mensaje:

> ⏹ Stopped

### Idle

> ⏹ Nothing to stop

### Ya cancelando

> ⏳ Already stopping…

### Escalación

> ⚠️ Agent not stopping, restarting…

---

## 14. `/help`

> 👋 acp-connector
> Send any message to your agent
>
> ⏹ /stop · cancel current task
> 💬 /sessions · list, new, switch, delete
> ⚙️ /settings · model, mode, thinking
> 📥 /queue · pending prompts
> ⏰ /jobs · scheduled prompts
> 🕐 /time · clocks
> 📊 /status · agent state
> 🌐 /a2a · peer network

(la línea 🌐 solo si a2a está enabled)

---

## 15. `/a2a`

### Status

> 🌐 A2A · donna
>
> approved (2)
> 1. lenovo-bot · seen 2h ago
> 2. fedora-bot · seen 5m ago
> pending (1)
> 3. random-peer
>
> _approve:_ /a2a approve random-peer

### Sin peers

> 🌐 A2A · donna
> No peers yet

### Join request recibido

> 🌐 Join request · random-peer
>
> _approve:_ /a2a approve random-peer
> _reject:_ /a2a reject random-peer

---

## 16. Permisos (ya existe, alineado al vocabulario)

> ⚠️ Permission required
>
> `rm -rf node_modules`
>
> `[ ✓ Allow ] [ ✗ Deny ]`

---

## Notas para la revisión

Casos que conviene mirar con lupa:

1. **RESUELTO** · Fusion verbatim siempre, cero parsing harness-específico
2. **RESUELTO** · footer completo de 3 acciones en texto fallback
3. **RESUELTO** · los prompts siempre se truncan (UI y logs), en queue, jobs y errores · longitud fija a definir
4. **RESUELTO** · botones sin ownership, solo `nombre · schedule`
5. **RESUELTO** · /help texto plano, setMyCommands es la capa interactiva
