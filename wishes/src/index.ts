import { createHmac, timingSafeEqual } from 'node:crypto';
import type {
	Address,
	CheckoutLineItem,
	CheckoutTotals,
	CommerceFailureKind
} from '@absolutejs/commerce';
import { verifyWishesSaleReport, verifyWishesDeclineReport } from './query';
import { createSavedCards } from './savedCards';
import {
	WishesTransactionError,
	addressFields,
	centsToAmount,
	parseWishesTransactionResponse,
	wishesFailureFor
} from './transaction';

export {
	WishesTransactionError,
	parseWishesTransactionResponse,
	wishesFailureFor
} from './transaction';
export type { WishesTransaction } from './transaction';
export type {
	WishesCardAgreement,
	WishesChargeSavedCardInput,
	WishesSaveCardInput,
	WishesSaveCardResult,
	WishesSavedCard
} from './savedCards';

export const WISHES_COLLECT_URL = 'https://api.wishes.inc/token/Collect.js';
export const WISHES_QUERY_URL = 'https://api.wishes.inc/api/query.php';
export const WISHES_TRANSACTION_URL = 'https://api.wishes.inc/api/transact.php';

export type WishesConfig = {
	privateKey: string;
	publicKey: string;
	transactionUrl?: string;
	queryUrl?: string;
	/** Where the browser loads Collect.js from, when it isn't Wishes' own. */
	collectUrl?: string;
	fetch?: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
};

export type WishesTokenizedSaleInput = {
	amountCents: number;
	billing?: Partial<Address>;
	currency?: string;
	description?: string;
	email?: string;
	idempotencyKey: string;
	lineItems: CheckoutLineItem[];
	metadata?: Record<string, string>;
	paymentToken: string;
	shipping?: Partial<Address>;
	totals: CheckoutTotals;
};

/** A payment report that couldn't be fetched, with why. */
export class WishesReportError extends Error {
	readonly commerceFailure: CommerceFailureKind;
	readonly status: number | undefined;
	constructor(
		message: string,
		facts: { status?: number; words?: string; error?: unknown }
	) {
		super(message, facts.error === undefined ? undefined : { cause: facts.error });
		this.name = 'WishesReportError';
		this.status = facts.status;
		this.commerceFailure = wishesFailureFor(facts);
	}
}

export const createWishesPayment = (config: WishesConfig) => {
	if (!config.privateKey.trim())
		throw new Error('Wishes private key is required');
	if (!config.publicKey.trim())
		throw new Error('Wishes public key is required');
	const fetcher = config.fetch ?? globalThis.fetch;
	const transactionUrl = config.transactionUrl ?? WISHES_TRANSACTION_URL;
	/** `needsId`: changes to the vault are answered without a transaction id. */
	const post = async (values: Record<string, string>, needsId: boolean) => {
		const response = await fetcher(transactionUrl, {
			body: new URLSearchParams({
				security_key: config.privateKey,
				...values
			}),
			headers: { 'content-type': 'application/x-www-form-urlencoded' },
			method: 'POST',
			signal: AbortSignal.timeout(30_000)
		}).catch((error: unknown) => {
			throw new WishesTransactionError('unknown', '', { error });
		});
		const transaction = parseWishesTransactionResponse(
			await response.text().catch(() => '')
		);
		const accepted = needsId
			? transaction.succeeded
			: transaction.raw.response === '1';
		if (!response.ok || !accepted)
			throw new WishesTransactionError(
				response.ok && transaction.raw.response === '2' ? 'declined' : 'unknown',
				transaction.responseCode,
				{ status: response.status, words: transaction.responseText }
			);
		if (transaction.orderId && transaction.orderId !== values.orderid)
			throw new WishesTransactionError('unknown');

		return transaction;
	};
	const postTransaction = (values: Record<string, string>) =>
		post(values, true);

	/** The gateway's transaction report for one order. Times out like the
	 *  transaction calls, and a refused key or outage says so. */
	const readReport = async (orderId: string) => {
		const response = await fetcher(config.queryUrl ?? WISHES_QUERY_URL, {
			body: new URLSearchParams({
				order_id: orderId,
				report_type: 'transaction',
				security_key: config.privateKey
			}),
			headers: { 'content-type': 'application/x-www-form-urlencoded' },
			method: 'POST',
			signal: AbortSignal.timeout(30_000)
		}).catch((error: unknown) => {
			throw new WishesReportError(
				'Payment report could not be retrieved: the gateway could not be reached',
				{ error }
			);
		});
		const text = await response.text().catch(() => '');
		const refusal = /<error_response>([^<]*)<\/error_response>|<error>([^<]*)<\/error>/iu.exec(text);
		if (!response.ok || refusal)
			throw new WishesReportError(
				`Payment report could not be retrieved (${response.status})${refusal ? `: ${refusal[1] ?? refusal[2]}` : ''}`,
				{
					status: response.ok ? 400 : response.status,
					words: refusal ? (refusal[1] ?? refusal[2]) : text.slice(0, 200)
				}
			);

		return text;
	};

	return {
		...createSavedCards(postTransaction, (values) => post(values, false)),
		collectScript: {
			publicKey: config.publicKey,
			src: config.collectUrl ?? WISHES_COLLECT_URL
		},
		/**
		 * Charge a browser-generated single-use token. The host never receives a card
		 * number, expiration date, or CVV.
		 */
		createTokenizedCheckout: (input: WishesTokenizedSaleInput) => {
			if (!input.paymentToken.trim())
				throw new Error('Wishes payment token is required');
			if ((input.currency ?? 'USD').toUpperCase() !== 'USD')
				throw new Error('Wishes checkout currently supports USD only');

			return postTransaction({
				...addressFields('', input.billing),
				...addressFields('shipping_', input.shipping),
				amount: centsToAmount(input.amountCents),
				currency: 'USD',
				email: input.email ?? '',
				...(input.description
					? { order_description: input.description }
					: {}),
				orderid: input.idempotencyKey,
				payment_token: input.paymentToken,
				shipping: centsToAmount(input.totals.shippingCents),
				tax: centsToAmount(input.totals.taxCents),
				type: 'sale'
			});
		},
		refundTransaction: (
			transactionId: string,
			idempotencyKey: string,
			amountCents?: number
		) =>
			postTransaction({
				...(amountCents === undefined
					? {}
					: { amount: centsToAmount(amountCents) }),
				orderid: idempotencyKey,
				transactionid: transactionId,
				type: 'refund'
			}),
		verifySale: async (expected: {
			orderId: string;
			amountCents: number;
		}) => {
			if (!/^[a-zA-Z0-9:_-]{1,160}$/u.test(expected.orderId))
				throw new Error('Invalid order reference');
			const report = await readReport(expected.orderId);

			return verifyWishesSaleReport(report, expected);
		},
		verifyDecline: async (expected: {
			orderId: string;
			amountCents: number;
		}) => {
			if (!/^[a-zA-Z0-9:_-]{1,160}$/u.test(expected.orderId))
				throw new Error('Invalid order reference');
			const report = await readReport(expected.orderId);

			return verifyWishesDeclineReport(report, expected);
		}
	};
};
export const verifyWishesWebhook = (
	payload: string,
	signatureHeader: string,
	signingKey: string
) => {
	const match = /^t=([^,]+),s=([a-f\d]+)$/iu.exec(signatureHeader.trim());
	if (!match) return false;
	const [, nonce, signature] = match;
	if (!nonce || !signature) return false;
	const observed = Buffer.from(signature, 'hex');
	const expected = Buffer.from(
		createHmac('sha256', signingKey)
			.update(`${nonce}.${payload}`)
			.digest('hex'),
		'hex'
	);

	return (
		observed.length === expected.length &&
		timingSafeEqual(observed, expected)
	);
};
