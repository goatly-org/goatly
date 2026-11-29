import {
  connectDevframe,
  consumeOtpFromUrl,
  readOtpFromUrl,
  type DevframeRpcClient,
} from "devframe/client"
import type { DatastoreRpc, LiveState } from "../protocol"
import { STATE_KEY } from "../protocol"

export type Call = <K extends keyof DatastoreRpc>(
  name: K,
  ...args: Parameters<DatastoreRpc[K]>
) => Promise<ReturnType<DatastoreRpc[K]>>

export interface Connection {
  client: DevframeRpcClient
  /** typed by the contract (the devframe client is typed by its own registry) */
  call: Call
  /** the page URL's one-time code (as `serve` opens it) being exchanged: whether it let us in */
  authorizing: Promise<boolean> | null
}

// inside the DevTools dock the frame inherits the parent window's connection and token; opened in its
// own tab it fetches ./__connection.json and asks for the one-time code (our form, not prompt())
export async function connect(): Promise<Connection> {
  const code = readOtpFromUrl()
  const client = await connectDevframe({ simpleAuth: false, otpParam: false, callTimeout: 30_000 })
  if (code) consumeOtpFromUrl()
  return {
    client,
    call: client.call as unknown as Call,
    authorizing: code ? authorizeWithCode(client, code) : null,
  }
}

/**
 * Exchanges the URL's one-time code once devframe has tried the stored token (else that refusal
 * would arrive after it); resolves with whether the browser is trusted. Ours, not devframe's: while
 * that runs the client is "unauthorized", and the code form would have another code printed.
 */
export async function authorizeWithCode(
  client: Pick<DevframeRpcClient, "status" | "isTrusted" | "events" | "requestTrustWithCode">,
  code: string,
): Promise<boolean> {
  if (client.status === "connecting")
    await new Promise<void>((resolve) => {
      const off = client.events.on("connection:status", () => {
        if (client.status === "connecting") return
        off()
        resolve()
      })
    })
  if (client.isTrusted) return true
  if (client.status !== "unauthorized") return false
  return client.requestTrustWithCode(code).catch(() => false)
}

/** subscribes to the Node side's change stamp; returns the unsubscriber */
export function watchLiveState(
  client: DevframeRpcClient,
  onState: (state: LiveState) => void,
): () => void {
  let off: (() => void) | undefined
  let disposed = false
  client.sharedState
    .get<LiveState>(STATE_KEY)
    .then((state) => {
      if (disposed) return
      onState(state.value())
      off = state.on("updated", onState)
    })
    .catch((error) => console.warn("[goatly-datastore] shared state", error))
  return () => {
    disposed = true
    off?.()
  }
}

export type ErrorCode = "NOT_FOUND" | "UNSUPPORTED" | "BAD_INPUT" | "STALE"

/** the contract's error code of a rejected call (messages start with it) */
export function errorCode(error: unknown): ErrorCode | null {
  const message = error instanceof Error ? error.message : String(error)
  const match = /\b(NOT_FOUND|UNSUPPORTED|BAD_INPUT|STALE)\b/.exec(message)
  return match ? (match[1] as ErrorCode) : null
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
