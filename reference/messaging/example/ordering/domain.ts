export type Order = { id: string; quantity: number }

export const placeOrder = (id: string, quantity: number): Order => {
    if (!Number.isInteger(quantity) || quantity < 1) {
        throw new Error("An order is for at least one piece")
    }
    return { id, quantity }
}
