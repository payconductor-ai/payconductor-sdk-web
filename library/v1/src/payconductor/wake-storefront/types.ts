/** Contexto do conector: `card` (checkout) ou `three-ds` (desafio pós-pedido). */
export type WakeStorefrontContext = "card" | "three-ds";

export type WakeStorefrontConfig = {
	context: WakeStorefrontContext;
	/** Public key da organização, recebida em `data-public-key`. */
	publicKey: string;
	/** `pagamento` da Wake, usado no `Fbits.Gateway.Pagamento`. */
	paymentId?: string;
	/** Pedido do PayConductor usado no desafio 3DS (`data-order-id`). */
	orderId?: string;
};
