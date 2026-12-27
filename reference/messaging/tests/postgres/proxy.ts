// A TCP proxy in front of Postgres, standing in for the network between messaging and its database: it can
// cut every connection and refuse new ones, or freeze them, so that they die silently, passing nothing and closing never.
import { createServer, type Server, Socket } from "node:net"

export type NetworkProxy = {
    /** `uri`, pointed at the proxy. */
    uri: string
    /** Closes every connection and refuses new ones until `restore`. */
    cut: () => void
    /** Passes nothing more on the connections open, without closing them; new ones pass. */
    freeze: () => void
    restore: () => void
    close: () => Promise<void>
}

export const proxy = async (uri: string): Promise<NetworkProxy> => {
    const target = new URL(uri)
    const open = new Set<Socket>()
    let refusing = false
    const server: Server = createServer(client => {
        if (refusing) {
            client.destroy()
            return
        }
        const upstream = new Socket()
        upstream.connect(Number(target.port), target.hostname)
        const pair = [client, upstream]
        for (const socket of pair) {
            open.add(socket)
            socket.on("close", () => {
                open.delete(socket)
                for (const other of pair) {
                    other.destroy()
                }
            })
            socket.on("error", () => undefined)
        }
        client.pipe(upstream)
        upstream.pipe(client)
    })
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve))
    const address = server.address()
    if (address === null || typeof address === "string") {
        throw new Error("The proxy listens on no port")
    }
    const through = new URL(uri)
    through.hostname = "127.0.0.1"
    through.port = String(address.port)
    return {
        uri: through.toString(),
        cut: () => {
            refusing = true
            for (const socket of open) {
                socket.destroy()
            }
        },
        freeze: () => {
            for (const socket of open) {
                socket.unpipe()
                socket.pause()
            }
        },
        restore: () => {
            refusing = false
        },
        close: async () => {
            for (const socket of open) {
                socket.destroy()
            }
            await new Promise<void>(resolve => server.close(() => resolve()))
        },
    }
}
