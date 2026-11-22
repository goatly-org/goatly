import { connectDevframe, type DevframeRpcClient } from "devframe/client"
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
}

// inside the DevTools dock the frame inherits the parent window's connection and token; opened in its
// own tab it fetches ./__connection.json and asks for the one-time code (our form, not prompt())
export async function connect(): Promise<Connection> {
  const client = await connectDevframe({ simpleAuth: false, callTimeout: 30_000 })
  return { client, call: client.call as unknown as Call }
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
      const emit = (value: unknown) => {
        if (isLiveState(value)) onState(value)
      }
      emit(state.value())
      off = state.on("updated", emit)
    })
    .catch((error) => console.warn("[lg-datastore] shared state", error))
  return () => {
    disposed = true
    off?.()
  }
}

function isLiveState(value: unknown): value is LiveState {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as LiveState).stamp === "object" &&
    (value as LiveState).stamp !== null
  )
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
