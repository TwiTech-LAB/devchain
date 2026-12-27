// The plugin runs inside OpenCode with the user's privileges. Keep it self-contained.
export const opencodeQuestionPlugin = String.raw`import { request } from "node:http"

function post(url, body, signal) {
  return new Promise((resolve, reject) => {
    const req = request(url, {
      method: "POST", signal, agent: false,
      headers: { "content-type": "application/json" }
    }, (res) => {
      res.on("error", reject)
      if ("accepted" in body) {
        res.resume()
        return resolve()
      }
      let text = ""
      res.setEncoding("utf8")
      res.on("data", chunk => { text += chunk })
      res.on("end", () => {
        if (res.statusCode !== 200 && res.statusCode !== 201) return resolve()
        try { resolve(JSON.parse(text)) } catch { resolve() }
      })
    })
    req.on("error", reject)
    req.end(JSON.stringify(body))
  })
}

export default {
  id: "devchain.question",
  async setup(ctx) {
    const { DEVCHAIN_API_URL: api, DEVCHAIN_SESSION_ID: sessionId } = process.env
    if (!api || !sessionId || typeof ctx.session?.form?.reply !== "function") return
    const stop = new AbortController()
    const { signal } = stop

    async function handle(form) {
      if (form?.metadata?.kind !== "question") return
      const tool = form.metadata.tool
      const call = { session: form.sessionID, message: tool?.messageID, id: tool?.id }
      const valid = value => typeof value === "string" && value.trim().length > 0
      if (![form.id, ...Object.values(call)].every(valid) || !Array.isArray(form.fields)) return
      const fields = form.fields.map(field => field.type)
      if (!fields.length || !fields.every(type => type === "string" || type === "multiselect")) return
      const keys = form.fields.map(field => field.key)
      if (!keys.every(valid) || new Set(keys).size !== fields.length) return
      const url = api + "/api/hooks/question-answer"
      const identity = { provider: "opencode", sessionId, call }
      const result = await post(url, { ...identity, fields }, signal)
      const parts = result?.parts
      if (signal.aborted || !Array.isArray(parts) || parts.length !== fields.length) return
      if (Object.keys(result).length !== 1) return
      const entries = []
      for (const [i, values] of parts.entries()) {
        if (!Array.isArray(values) || !values.length || !values.every(valid)) return
        if (fields[i] === "string" && values.length !== 1) return
        entries.push([keys[i], fields[i] === "string" ? values[0] : values])
      }
      let accepted = true
      try {
        await ctx.session.form.reply({
          sessionID: call.session, formID: form.id, answer: Object.fromEntries(entries)
        })
      } catch (error) {
        if (error?._tag !== "Form.AlreadySettledError") return
        accepted = false
      }
      // The form is settled. A lost acknowledgement must never repeat the reply.
      await post(url, { ...identity, accepted }, AbortSignal.any([signal, AbortSignal.timeout(5000)]))
    }

    async function listen() {
      for await (const event of ctx.event.subscribe({ types: ["form.created"], signal })) {
        if (event.type === "form.created") void handle(event.data?.form).catch(() => {})
      }
    }
    void listen().catch(() => {})
    return () => stop.abort()
  }
}
`;
