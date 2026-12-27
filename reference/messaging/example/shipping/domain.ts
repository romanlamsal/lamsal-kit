export type Shipment = { orderId: string; parcels: number }

const PIECES_PER_PARCEL = 10

export const scheduleShipment = (orderId: string, pieces: number): Shipment => ({
    orderId,
    parcels: Math.ceil(pieces / PIECES_PER_PARCEL),
})
