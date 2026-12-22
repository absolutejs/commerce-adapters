import { createHmac, timingSafeEqual } from 'node:crypto';
import type {
	Address,
	CheckoutLineItem,
	CheckoutTotals,
	CommerceFailureKind
} from '@absolutejs/commerce';
import { verifyWishesSaleReport, verifyWishesDeclineReport } from './query';

export const WISHES_COLLECT_URL = 'https://api.wishes.inc/token/Collect.js';
export const WISHES_QUERY_URL = 'https://api.wishes.inc/api/query.php';
export const WISHES_TRANSACTION_URL = 'https://api.wishes.inc/api/transact.php';

export type WishesConfig = {
	privateKey: string;
	publicKey: string;
	transactionUrl?: string;
	queryUrl?: string;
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

export type WishesTransaction = {
	authorizationCode: string | null;
	id: string;
	orderId: string;
	responseCode: string;
	responseText: string;
	succeeded: boolean;
	raw: Record<string, string>;
};

const centsToAmount = (cents: number) => {
	if (!Number.isSafeInteger(cents) || cents < 0)
		throw new Error(
			'Wishes amount must be a non-negative integer in cents'
		);

	return (cents / 100).toFixed(2);
};

export const parseWishesTransactionResponse = (
	body: string
): WishesTransaction => {
	const values = Object.fromEntries(new URLSearchParams(body));
	const id = values.transactionid ?? '';
	const orderId = values.orderid ?? '';

	return {
		authorizationCode: values.authcode || null,
		id,
		orderId,
		raw: values,
		responseCode: values.response_code ?? '',
		responseText: values.responsetext ?? '',
		succeeded: values.response === '1' && Boolean(id)
	};
};

const addressFields = (
	prefix: '' | 'shipping_',
	address?: Partial<Address>
): Record<string, string> => {
	if (!address) return {};
	const name = address.name?.trim().split(/\s+/u) ?? [];

	return Object.fromEntries(
		Object.entries({
			[`${prefix}firstname`]: name.shift(),
			[`${prefix}lastname`]: name.join(' '),
			[`${prefix}address1`]: address.street1,
			[`${prefix}address2`]: address.street2,
			[`${prefix}city`]: address.city,
			[`${prefix}state`]: address.state,
			[`${prefix}zip`]: address.zip,
			[`${prefix}country`]: address.country,
			[`${prefix}phone`]: address.phone
		}).filter((entry): entry is [string, string] => Boolean(entry[1]))
	);
};

const CREDENTIAL_WORDS =
	/authentication failed|invalid (?:security|api|private) key|security key|unauthori[sz]ed/iu;

/** What a Wishes failure means for `@absolutejs/commerce/health`, from the
 *  HTTP status and the gateway's own words. */
export const wishesFailureFor = (facts: {
	status?: number;
	words?: string;
	error?: unknown;
}): CommerceFailureKind => {
	if (facts.words && CREDENTIAL_WORDS.test(facts.words)) return 'credentials';
	if (facts.status === undefined) {
		const name = facts.error instanceof Error ? facts.error.name : '';
		return name === 'TimeoutError' ? 'timeout' : 'down';
	}
	if (facts.status === 401 || facts.status === 403) return 'credentials';
	if (facts.status === 429) return 'busy';
	if (facts.status === 408 || facts.status === 504) return 'timeout';
	if (facts.status >= 500) return 'down';
	if (facts.status >= 400) return 'rejected';
	return 'error';
};

/** Only a documented response=2 proves a decline; network/system errors remain unknown. */
export class WishesTransactionError extends Error {
	/** For `@absolutejs/commerce/health`: a decline is the gateway working. */
	readonly commerceFailure: CommerceFailureKind | 'declined';
	constructor(
		public readonly outcome: 'declined' | 'unknown',
		public readonly responseCode = '',
		facts: { status?: number; words?: string; error?: unknown } = {},
	) {
		super(
			outcome === 'declined'
				? 'The card was declined. Use another payment method.'
				: `The payment result is not confirmed. Reconcile before retrying.${facts.words ? ` (${facts.words})` : ''}`,
			facts.error === undefined ? undefined : { cause: facts.error }
		);
		this.name = 'WishesTransactionError';
		this.commerceFailure =
			outcome === 'declined' ? 'declined' : wishesFailureFor(facts);
	}
}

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
	const postTransaction = async (values: Record<string, string>) => {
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
		if (!response.ok || !transaction.succeeded)
			throw new WishesTransactionError(
				response.ok && transaction.raw.response === '2' ? 'declined' : 'unknown',
				transaction.responseCode,
				{ status: response.status, words: transaction.responseText }
			);
		if (transaction.orderId && transaction.orderId !== values.orderid)
			throw new WishesTransactionError('unknown');

		return transaction;
	};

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
		collectScript: {
			publicKey: config.publicKey,
			src: WISHES_COLLECT_URL
		},
		/**
		 * Charge a browser-generated single-use token. CBS never receives a card
		 * number, expiration date, or CVV.
		 */
		createTokenizedCheckout: (input: WishesTokenizedSaleInput) => {
			if (!input.paymentToken.trim())
				throw new Error('Wishes payment token is required');
			if ((input.currency ?? 'USD').toUpperCase() !== 'USD')
				throw new Error(
					'Wishes CBS checkout currently supports USD only'
				);

			return postTransaction({
				...addressFields('', input.billing),
				...addressFields('shipping_', input.shipping),
				amount: centsToAmount(input.amountCents),
				currency: 'USD',
				email: input.email ?? '',
				order_description:
					input.description ?? 'Corporate Brand Stores order',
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
