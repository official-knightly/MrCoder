import { define } from "@opencode/plugin/effect/plugin"
import { Effect, Option, Schema } from "effect"
import type { IncomingMessage, ServerResponse } from "node:http"
import { Environment } from "../../environment/index.js"
import { createLocalProviderPlugin } from "./local.js"

const MODEL = {
  id: "gemma-4-e2b",
  name: "Gemma 4 E2B (Ultra-Light / 2.8 GB)",
  repo: "ggml-org/gemma-4-E2B-it-GGUF",
  file: "gemma-4-E2B-it-Q4_0.gguf",
} as const

const PORT = 39201
const ORIGIN = `http://127.0.0.1:${PORT}`

const ModelList = Schema.Struct({
  data: Schema.Array(Schema.Struct({ id: Schema.String })),
})

const local = createLocalProviderPlugin({
  id: "mrcoder.provider.gemma",
  providerID: "mrcoder-gemma",
  name: "MrCoder Gemma",
  origin: ORIGIN,
  discover: (client) => client.getJson("/v1/models", ModelList).pipe(Effect.map((response) => response.data)),
  model: (item) => ({
    id: item.id,
    name: MODEL.name,
    family: "gemma-4",
    tools: true,
    context: 16_384,
  }),
})()

let server: { listening: boolean } | undefined
let startPromise: Promise<void> | undefined
let runtime: { session: any; defineChatSessionFunction: any } | undefined
let inferenceQueue: Promise<unknown> = Promise.resolve()

function json(response: ServerResponse, status: number, value: unknown) {
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  })
  response.end(JSON.stringify(value))
}

async function readBody(request: IncomingMessage) {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of request) {
    const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += data.length
    if (size > 8 * 1024 * 1024) throw new Error("Request body is too large")
    chunks.push(data)
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"))
}

async function loadModel() {
  if (runtime) return runtime
  const [
    { getLlama, LlamaChatSession, defineChatSessionFunction },
    { downloadFile },
    fs,
    path,
    os,
    nodeFs,
    nodeStream,
    streamPromises,
  ] = await Promise.all([
    import("node-llama-cpp"),
    import("@huggingface/hub"),
    import("node:fs/promises"),
    import("node:path"),
    import("node:os"),
    import("node:fs"),
    import("node:stream"),
    import("node:stream/promises"),
  ])

  const modelsDir = path.join(os.homedir(), ".mrcoder", "models")
  await fs.mkdir(modelsDir, { recursive: true })
  const modelPath = path.join(modelsDir, MODEL.file)
  const present = await fs.stat(modelPath).then(() => true).catch(() => false)

  if (!present) {
    const download = await downloadFile({ repo: MODEL.repo, path: MODEL.file })
    if (!download) throw new Error("Gemma 4 E2B could not be downloaded from Hugging Face")
    const temporary = `${modelPath}.download-${process.pid}`
    try {
      await streamPromises.pipeline(
        nodeStream.Readable.fromWeb(download.stream() as any),
        nodeFs.createWriteStream(temporary),
      )
      await fs.rename(temporary, modelPath)
    } catch (error) {
      await fs.rm(temporary, { force: true })
      throw error
    }
  }

  const llama = await getLlama()
  const model = await llama.loadModel({ modelPath })
  const context = await model.createContext({ contextSize: 16_384 })
  const session = new LlamaChatSession({ contextSequence: context.getSequence() })
  runtime = { session, defineChatSessionFunction }
  return runtime
}

function textOf(message: any) {
  if (typeof message.content === "string") return message.content
  if (Array.isArray(message.content))
    return message.content.map((part: any) => (typeof part?.text === "string" ? part.text : "")).filter(Boolean).join("\n")
  return ""
}

function promptOf(messages: any[]) {
  return messages.map((message) => {
    const role = String(message.role ?? "user").toUpperCase()
    const content = textOf(message)
    if (message.role === "tool") return `TOOL RESULT (${message.tool_call_id ?? "unknown"}):\n${content}`
    return `${role}:\n${content}`
  }).join("\n\n")
}

async function complete(request: any) {
  const task = inferenceQueue.then(async () => {
    const loaded = await loadModel()
    loaded.session.resetChatHistory()

    const functions: Record<string, any> = {}
    for (const tool of Array.isArray(request.tools) ? request.tools : []) {
      if (tool?.type !== "function" || !tool.function?.name) continue
      const name = String(tool.function.name)
      functions[name] = loaded.defineChatSessionFunction({
        description: String(tool.function.description ?? ""),
        params: tool.function.parameters ?? { type: "object", properties: {} },
        async handler(params: unknown) {
          return { mrcoderToolCall: true, name, params }
        },
      })
    }

    const result = await loaded.session.promptWithMeta(promptOf(request.messages ?? []), {
      maxTokens: Number.isInteger(request.max_tokens) ? request.max_tokens : 2048,
      ...(Object.keys(functions).length ? { functions } : {}),
    })
    const calls = result.response.filter(
      (item: any) => item && typeof item === "object" && typeof item.functionName === "string",
    )
    return {
      id: `chatcmpl-${crypto.randomUUID()}`,
      object: "chat.completion",
      created: Math.floor(Date.now() / 1000),
      model: MODEL.id,
      choices: [{
        index: 0,
        message: {
          role: "assistant",
          content: calls.length ? (result.responseText || null) : result.responseText,
          ...(calls.length ? {
            tool_calls: calls.map((call: any) => ({
              id: `call_${crypto.randomUUID()}`,
              type: "function",
              function: { name: call.functionName, arguments: JSON.stringify(call.params ?? {}) },
            })),
          } : {}),
        },
        finish_reason: calls.length ? "tool_calls" : "stop",
      }],
      usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    }
  })
  inferenceQueue = task.then(() => undefined, () => undefined)
  return task
}

async function handle(request: IncomingMessage, response: ServerResponse) {
  const url = new URL(request.url ?? "/", ORIGIN)
  if (request.method === "GET" && url.pathname === "/health")
    return json(response, 200, { ok: true, model: MODEL.id, loaded: Boolean(runtime) })

  if (request.method === "GET" && url.pathname === "/v1/models")
    return json(response, 200, {
      object: "list",
      data: [{ id: MODEL.id, object: "model", created: 0, owned_by: "mrcoder" }],
    })

  if (request.method === "POST" && url.pathname === "/v1/chat/completions") {
    try {
      const body = await readBody(request)
      const result = await complete(body)
      if (!body.stream) return json(response, 200, result)

      response.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache",
        connection: "keep-alive",
      })
      const choice = result.choices[0]
      const message = choice.message
      if (message.content) response.write(`data: ${JSON.stringify({
        id: result.id, object: "chat.completion.chunk", created: result.created, model: MODEL.id,
        choices: [{ index: 0, delta: { content: message.content }, finish_reason: null }],
      })}\n\n`)
      if (message.tool_calls) response.write(`data: ${JSON.stringify({
        id: result.id, object: "chat.completion.chunk", created: result.created, model: MODEL.id,
        choices: [{ index: 0, delta: { tool_calls: message.tool_calls.map((call: any, index: number) => ({ ...call, index })) }, finish_reason: null }],
      })}\n\n`)
      response.write(`data: ${JSON.stringify({
        id: result.id, object: "chat.completion.chunk", created: result.created, model: MODEL.id,
        choices: [{ index: 0, delta: {}, finish_reason: choice.finish_reason }],
      })}\n\n`)
      return response.end("data: [DONE]\n\n")
    } catch (error) {
      return json(response, 500, {
        error: { message: error instanceof Error ? error.message : String(error), type: "server_error" },
      })
    }
  }
  return json(response, 404, { error: { message: "Not found", type: "not_found" } })
}

async function startServer() {
  if (server?.listening) return
  if (startPromise) return startPromise
  const { createServer } = await import("node:http")
  startPromise = new Promise<void>((resolve, reject) => {
    const instance = createServer((request, response) => {
      void handle(request, response).catch((error) => {
        if (!response.headersSent) json(response, 500, { error: { message: String(error) } })
        else response.destroy(error instanceof Error ? error : undefined)
      })
    })
    instance.once("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "EADDRINUSE") {
        fetch(`${ORIGIN}/health`).then((result) => {
          if (result.ok) resolve()
          else reject(new Error(`MrCoder Gemma server port ${PORT} is already in use`))
        }).catch(reject)
        return
      }
      reject(error)
    })
    instance.listen(PORT, "127.0.0.1", () => {
      server = instance
      resolve()
    })
  }).catch((error) => {
    startPromise = undefined
    throw error
  })
  return startPromise
}

export const GemmaPlugin = define({
  id: "mrcoder.provider.gemma",
  effect: Effect.fn(function* (ctx) {
    const environment = yield* Effect.serviceOption(Environment.Service)
    const remote = Option.isSome(environment) && !environment.value.local
    if (!remote) {
      yield* Effect.tryPromise({ try: startServer, catch: (cause) => cause }).pipe(
        Effect.catch((cause) => Effect.logWarning("MrCoder Gemma local runtime could not start", { cause })),
      )
    }
    yield* local.effect(ctx)
  }),
})
