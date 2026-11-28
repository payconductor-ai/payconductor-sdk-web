import { DocumentType } from "../iframe/types";
import { PayConductor3DSSDK, ThreeDSecureResultStatus } from "../three-ds";
import type { ThreeDSecureResult } from "../three-ds";
import { PayConductorTokenizerSDK } from "../tokenizer";
import type { CreateCardInput, CreateCustomerInput } from "../tokenizer/types";
import type { WakeStorefrontConfig } from "./types";

/** Container onde a Wake injeta o formulário nativo de cartão. */
const CARD_CONTAINER_SELECTOR = "[data-gateway-cartao]";
/** Container do desafio 3DS, devolvido no HTML do `/confirmation`. */
const THREE_DS_CONTAINER_ID = "payconductor-wake-3ds";
/** Campo do `form` lido pelo `/payment` (`WakeCardForm`): cartão salvo ou token. */
const TOKEN_FIELD = "chaveCartao";
const LOG_PREFIX = "[PayConductor]";

/** Apelidos de input por dado de cartão (o formulário nativo da Wake varia por loja). */
const CARD_FIELDS = {
	number: ["numerocartao", "numero", "number", "pan"],
	holder: [
		"nomeimpresso",
		"nomedocartao",
		"nomecartao",
		"titular",
		"holdername",
		"name",
	],
	cvv: ["cvv", "cvc", "codigoseguranca", "seguranca"],
	validity: ["validade", "vencimento", "expiry"],
	month: ["mes", "month"],
	year: ["ano", "year"],
} as const;

/** Apelidos de input por dado do comprador (o token fica vinculado a ele). */
const CUSTOMER_FIELDS = {
	document: ["cnpj", "cpf", "documento"],
	cnpj: ["cnpj"],
	email: ["email"],
	name: ["nomecompleto", "nome", "name", "cliente"],
	phone: ["telefone", "celular", "phone", "fone"],
} as const;

/**
 * Conector da Wake Commerce carregado pela loja.
 *
 * O contexto vem do próprio `<script>` (`data-*` na URL ou atributos):
 * - `card`: formulário nativo de cartão + tokenização no `onValidate`;
 * - `three-ds`: desafio conduzido no container do `/confirmation`.
 *
 * O bundle é autocontido: importa `PayConductorTokenizerSDK` e `PayConductor3DSSDK`,
 * então não depende da ordem de outros scripts na página.
 */
export class PayConductorWakeStorefrontSDK {
	/** Token do cartão atual (salvo ou tokenizado); vazio quando não há token. */
	private cardToken = "";

	constructor(
		private readonly config: WakeStorefrontConfig,
		private readonly script: HTMLScriptElement,
	) {}

	static init(script: HTMLOrSVGScriptElement | null): void {
		if (!(script instanceof HTMLScriptElement)) {
			return;
		}

		const params = PayConductorWakeStorefrontSDK.readParams(script);
		const context = params.context;

		if (context !== "card" && context !== "three-ds") {
			console.error(
				`${LOG_PREFIX} contexto de script inválido (${context || "ausente"}).`,
			);
			return;
		}

		new PayConductorWakeStorefrontSDK(
			{
				context,
				publicKey: params.publicKey ?? "",
				paymentId: params.paymentId,
				orderId: params.orderId,
			},
			script,
		).start();
	}

	// ------------------------------------------------------------------ entrada

	private start(): void {
		if (this.config.context === "card") {
			this.cardCheckout();
			return;
		}

		this.threeDsChallenge();
	}

	// ----------------------------------------------------------- contexto card

	/**
	 * Checkout de cartão: a Wake injeta o formulário nativo dentro de
	 * `[data-gateway-cartao]`. Na validação o cartão é tokenizado e o token vai para
	 * `chaveCartao`, lido pelo `/payment` (`form.chaveCartao`).
	 */
	private cardCheckout(): void {
		const pagamento = window.Fbits?.Gateway?.Pagamento;
		const utils = window.Fbits?.Gateway?.Utils;
		if (!pagamento || !utils) {
			return;
		}

		const paymentId =
			this.config.paymentId ||
			utils.GetParameterByName("pagamento", this.script.src);
		if (!paymentId) {
			return;
		}

		pagamento.Adicionar(
			paymentId,
			() => this.onCardValidate(),
			() => this.onCardPay(),
			() => this.onCardLoaded(),
		);
	}

	/** Scripts carregados: liga o comportamento de cartão salvo ao formulário. */
	private onCardLoaded(): void {
		const container = this.cardContainer();
		if (!container) {
			return;
		}

		container.addEventListener("change", () => this.syncSavedCard(container));

		this.syncSavedCard(container);
	}

	/** Validação: retorna `true`/`Promise<boolean>` — a Wake aguarda a tokenização. */
	private onCardValidate(): boolean | Promise<boolean> {
		const container = this.cardContainer();
		if (!container) {
			return true;
		}

		const saved = this.selectedSavedCard(container);
		if (saved) {
			this.cardToken = saved;
			this.setHidden(container, TOKEN_FIELD, saved);
			return true;
		}

		const card = this.readCard(container);
		// Form incompleto: a própria Wake exibe o erro dos campos obrigatórios.
		if (!card) {
			this.cardToken = "";
			return true;
		}

		if (!this.config.publicKey) {
			this.cardToken = "";
			console.warn(
				`${LOG_PREFIX} script sem public key; enviando o formulário original.`,
			);
			return true;
		}

		const customer = this.readCustomer(this.closestForm(container) ?? document);

		return new PayConductorTokenizerSDK(this.config.publicKey)
			.tokenizeCard({ card, customer })
			.then((cardToken) => {
				this.cardToken = cardToken;
				this.setHidden(container, TOKEN_FIELD, cardToken);
				return true;
			})
			.catch((error) => {
				// Falha na tokenização (ex.: organização sem provedor): o `/payment`
				// continua aceitando os dados do formulário como fallback.
				this.cardToken = "";
				console.warn(`${LOG_PREFIX} falha ao tokenizar o cartão.`, error);
				return true;
			});
	}

	/**
	 * Executado depois de todas as validações e antes da Wake coletar o `form`: com o
	 * token em mãos os campos do cartão são limpos (PAN/CVV nunca chegam à Wake).
	 */
	private onCardPay(): void {
		const container = this.cardContainer();
		if (container && this.cardToken) {
			this.clearCardFields(container);
		}
	}

	// ------------------------------------------------------ contexto three-ds

	/**
	 * Desafio 3DS (pós-criação do pedido) no container devolvido pelo `/confirmation`.
	 */
	private threeDsChallenge(): void {
		const container = document.getElementById(THREE_DS_CONTAINER_ID);
		if (!container) {
			return;
		}

		const { orderId, publicKey } = this.config;
		if (!orderId || !publicKey) {
			container.textContent =
				"Não foi possível iniciar a autenticação do cartão.";
			return;
		}

		container.textContent = "Aguardando autenticação do cartão...";

		const sdk = new PayConductor3DSSDK({ orderId, publicKey });

		sdk
			.authenticate()
			.then((result) => {
				container.textContent = PayConductorWakeStorefrontSDK.challengeMessage(result);
			})
			.catch((error) => {
				console.error(`${LOG_PREFIX} falha na autenticação 3DS.`, error);
				container.textContent =
					"Não foi possível autenticar o cartão. Tente novamente.";
			})
			.finally(() => sdk.destroy());
	}

	// ------------------------------------------------------------------ cartão

	/** Elemento onde a Wake injetou o formulário nativo de cartão. */
	private cardContainer(): Element | null {
		return document.querySelector(CARD_CONTAINER_SELECTOR);
	}

	/** `<form>` que contém o container (usado no comprador). */
	private closestForm(container: Element): HTMLFormElement | null {
		const form = container.closest("form");

		return form instanceof HTMLFormElement ? form : null;
	}

	/** Cartão preenchido no formulário nativo da Wake (ou `null` se incompleto). */
	private readCard(container: Element): CreateCardInput | null {
		const number = PayConductorWakeStorefrontSDK.digits(
			this.fieldValue(container, CARD_FIELDS.number),
		);
		const holderName = this.fieldValue(container, CARD_FIELDS.holder);
		const cvv = PayConductorWakeStorefrontSDK.digits(
			this.fieldValue(container, CARD_FIELDS.cvv),
		);
		const { month, year } = this.readExpiration(container);

		if (!number || !holderName || !cvv || !month || !year) {
			return null;
		}

		return { number, holderName, cvv, expiration: { month, year } };
	}

	/** Validade do cartão (`validade`/`vencimento` juntos ou `mes`/`ano` separados). */
	private readExpiration(container: Element): { month?: number; year?: number } {
		const validity = this.fieldValue(container, CARD_FIELDS.validity);

		if (validity) {
			const parts = validity.split(/[/\-.]/);
			const month = Number(PayConductorWakeStorefrontSDK.digits(parts[0]));
			const year = PayConductorWakeStorefrontSDK.toYear(parts[1]);
			if (month && year) return { month, year };
		}

		return {
			month:
				Number(
					PayConductorWakeStorefrontSDK.digits(
						this.fieldValue(container, CARD_FIELDS.month),
					),
				) || undefined,
			year: PayConductorWakeStorefrontSDK.toYear(
				this.fieldValue(container, CARD_FIELDS.year),
			),
		};
	}

	/** Dados do comprador para o tokenizer. */
	private readCustomer(scope: ParentNode): CreateCustomerInput {
		const documentNumber = PayConductorWakeStorefrontSDK.digits(
			this.fieldValue(scope, CUSTOMER_FIELDS.document),
		);
		const phone = PayConductorWakeStorefrontSDK.digits(
			this.fieldValue(scope, CUSTOMER_FIELDS.phone),
		);
		const isCompany = Boolean(
			PayConductorWakeStorefrontSDK.digits(
				this.fieldValue(scope, CUSTOMER_FIELDS.cnpj),
			),
		);

		return {
			documentNumber,
			documentType: isCompany ? DocumentType.Cnpj : DocumentType.Cpf,
			email: this.fieldValue(scope, CUSTOMER_FIELDS.email).toLowerCase(),
			name: this.fieldValue(scope, CUSTOMER_FIELDS.name),
			phoneNumber: phone ? `+55${phone}` : "",
		};
	}

	/** Limpa PAN/CVV/validade antes do envio: a Wake não pode receber dados sensíveis. */
	private clearCardFields(container: Element): void {
		const aliases: ReadonlyArray<readonly string[]> = [
			CARD_FIELDS.number,
			CARD_FIELDS.cvv,
			CARD_FIELDS.validity,
			CARD_FIELDS.month,
			CARD_FIELDS.year,
		];

		for (const field of aliases) {
			const input = this.findInput(container, field);
			if (input) input.value = "";
		}
	}

	/** Cartão salvo escolhido no checkout (vazio quando o comprador usa um novo). */
	private selectedSavedCard(container: Element): string {
		const selected = container.querySelector<HTMLInputElement>(
			'input[name="cartaoSalvo"]:checked, input[name="chaveCartaoRadio"]:checked, [data-wake-saved-card]:checked',
		);

		return selected ? String(selected.value || "").trim() : "";
	}

	/** Mantém `chaveCartao` alinhado ao cartão salvo selecionado. */
	private syncSavedCard(container: Element): void {
		this.setHidden(container, TOKEN_FIELD, this.selectedSavedCard(container));
	}

	// ------------------------------------------------------- helpers de input

	/** Primeiro input cujo `name`/`data-name` contenha um dos apelidos (por prioridade). */
	private findInput(
		scope: ParentNode,
		aliases: readonly string[],
	): HTMLInputElement | null {
		const inputs = Array.from(
			scope.querySelectorAll<HTMLInputElement>("input"),
		);

		for (const alias of aliases) {
			for (const input of inputs) {
				const name = (
					input.name ||
					input.getAttribute("data-name") ||
					""
				).toLowerCase();

				if (name && name.includes(alias)) return input;
			}
		}

		return null;
	}

	private fieldValue(scope: ParentNode, aliases: readonly string[]): string {
		const input = this.findInput(scope, aliases);
		return input ? String(input.value || "").trim() : "";
	}

	/** Cria/atualiza o input hidden que a Wake envia em `pagamento.form`. */
	private setHidden(container: Element, name: string, value: string): void {
		let hidden = container.querySelector<HTMLInputElement>(
			`input[name="${name}"]`,
		);
		if (!hidden) {
			hidden = document.createElement("input");
			hidden.type = "hidden";
			hidden.name = name;
			container.appendChild(hidden);
		}

		hidden.value = value || "";
	}

	// ------------------------------------------------------------------ utils

	/** `data-public-key` → `publicKey`; chaves sem o prefixo `data-` são preservadas. */
	private static normalizeParamKey(key: string): string {
		const name = key.startsWith("data-") ? key.slice(5) : key;

		return name.replace(/-([a-z0-9])/g, (_match, char: string) =>
			char.toUpperCase(),
		);
	}

	/** `data-*` do `<script>` (atributos) com fallback na query string da URL. */
	private static readParams(script: HTMLScriptElement): Record<string, string> {
		const params: Record<string, string> = {};
		const query = script.src.split("?")[1] ?? "";

		for (const pair of query.split("&")) {
			if (!pair) continue;

			const separator = pair.indexOf("=");
			const key = separator === -1 ? pair : pair.slice(0, separator);
			const value = separator === -1 ? "" : pair.slice(separator + 1);
			const name = PayConductorWakeStorefrontSDK.normalizeParamKey(key);
			if (!name) continue;

			try {
				params[name] = decodeURIComponent(value.replace(/\+/g, " "));
			} catch {
				params[name] = value;
			}
		}

		for (const [key, value] of Object.entries(script.dataset)) {
			if (value !== undefined) params[key] = value;
		}

		return params;
	}

	private static digits(value: unknown): string {
		return String(value ?? "").replace(/\D/g, "");
	}

	/** Ano com 2 dígitos vira 20xx. */
	private static toYear(value: unknown): number | undefined {
		const parsed = Number(PayConductorWakeStorefrontSDK.digits(value));
		if (!parsed) return undefined;

		return parsed < 100 ? 2000 + parsed : parsed;
	}

	/** Mensagem exibida no container do desafio conforme o resultado do SDK. */
	private static challengeMessage(result: ThreeDSecureResult): string {
		if (result.status === ThreeDSecureResultStatus.Success) {
			return "Autenticação enviada. O status do pedido será atualizado em instantes.";
		}

		const message = result.failureReason || result.error?.message;
		if (message) return message;

		return "Não foi possível autenticar o cartão.";
	}
}
