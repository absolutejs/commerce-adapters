import type { Address, CommerceFailureKind } from '@absolutejs/commerce';

export type WishesTransaction = {
	authorizationCode: string | null;
	id: string;
	orderId: string;
	responseCode: string;
	responseText: string;
	succeeded: boolean;
	raw: Record<string, string>;
};

export const centsToAmount = (cents: number) => {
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

export const addressFields = (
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
