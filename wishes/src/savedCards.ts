/** Cards kept in the gateway's customer vault, and charges against them.
 *  Contract: the Payment API's "Customer Vault" and "Credential on File"
 *  sections (NMI-compatible). The card itself never reaches the host. */
import type { Address } from '@absolutejs/commerce';
import {
	WishesTransactionError,
	addressFields,
	centsToAmount,
	type WishesTransaction
} from './transaction';

/** What the payer agreed to. The card networks keep these apart: a card saved
 *  for one can't be charged under the other without asking again. */
export type WishesCardAgreement = 'recurring' | 'unscheduled';

export type WishesSaveCardInput = {
	agreement: WishesCardAgreement;
	billing?: Partial<Address>;
	/** Take a payment with the same token. Without it the card is only checked. */
	charge?: { amountCents: number; description?: string };
	/** The host's own id for the payer, which becomes the vault id. Choosing it
	 *  up front means a lost answer still leaves the card findable. */
	customerId: string;
	email?: string;
	idempotencyKey: string;
	/** From Collect.js; usable once. */
	paymentToken: string;
	/** The payer already has a card here and this one takes its place. */
	replace?: boolean;
};

/** Store this: every later charge needs all three. */
export type WishesSavedCard = {
	agreement: WishesCardAgreement;
	customerId: string;
	initialTransactionId: string;
};

export type WishesSaveCardResult = {
	/** Null when the payment went through but the gateway didn't confirm keeping
	 *  the card. The money has moved: record it, then ask for the card again. */
	card: WishesSavedCard | null;
	transaction: WishesTransaction;
};

export type WishesChargeSavedCardInput = {
	amountCents: number;
	card: WishesSavedCard;
	description?: string;
	idempotencyKey: string;
	/** `customer` when the payer is there pressing the button. */
	initiatedBy: 'customer' | 'merchant';
};

type Post = (values: Record<string, string>) => Promise<WishesTransaction>;

const requireId = (value: string, what: string) => {
	if (!/^[a-zA-Z0-9_-]{1,64}$/u.test(value))
		throw new Error(`Invalid ${what}`);

	return value;
};
const requireOrder = (value: string) => {
	if (!/^[a-zA-Z0-9:_-]{1,160}$/u.test(value))
		throw new Error('Invalid order reference');

	return value;
};
const requireAmount = (cents: number) => {
	if (!Number.isSafeInteger(cents) || cents <= 0)
		throw new Error('A charge must be a positive number of cents');

	return centsToAmount(cents);
};
const agreementFields = (
	agreement: WishesCardAgreement
): Record<string, string> =>
	agreement === 'recurring' ? { billing_method: 'recurring' } : {};
const described = (description?: string): Record<string, string> =>
	description ? { order_description: description } : {};

export const createSavedCards = (post: Post, change: Post) => ({
	/** Charge a saved card. An `unknown` outcome may have taken the money: look
	 *  it up with `verifySale` before trying again. */
	chargeSavedCard: async (input: WishesChargeSavedCardInput) =>
		post({
			...agreementFields(input.card.agreement),
			...described(input.description),
			amount: requireAmount(input.amountCents),
			currency: 'USD',
			customer_vault_id: requireId(input.card.customerId, 'customer id'),
			initial_transaction_id: requireId(
				input.card.initialTransactionId,
				'initial transaction id'
			),
			initiated_by: input.initiatedBy,
			orderid: requireOrder(input.idempotencyKey),
			stored_credential_indicator: 'used',
			type: 'sale'
		}),
	/** Forget a payer's card. */
	removeSavedCard: async (customerId: string) => {
		await change({
			customer_vault: 'delete_customer',
			customer_vault_id: requireId(customerId, 'customer id')
		});
	},
	/** Keep a card for later, with or without a first payment. */
	saveCard: async (
		input: WishesSaveCardInput
	): Promise<WishesSaveCardResult> => {
		const customerId = requireId(input.customerId, 'customer id');
		if (!input.paymentToken.trim())
			throw new Error('Wishes payment token is required');
		const transaction = await post({
			...addressFields('', input.billing),
			...agreementFields(input.agreement),
			...described(input.charge?.description),
			...(input.charge
				? {
						amount: requireAmount(input.charge.amountCents),
						currency: 'USD',
						type: 'sale'
					}
				: { type: 'validate' }),
			...(input.email ? { email: input.email } : {}),
			customer_vault: input.replace ? 'update_customer' : 'add_customer',
			customer_vault_id: customerId,
			initiated_by: 'customer',
			orderid: requireOrder(input.idempotencyKey),
			payment_token: input.paymentToken,
			stored_credential_indicator: 'stored'
		});
		const kept = transaction.raw.customer_vault_id === customerId;
		if (!kept && !input.charge)
			throw new WishesTransactionError('unknown', transaction.responseCode, {
				status: 400,
				words: 'the gateway did not confirm saving the card'
			});

		return {
			card: kept
				? {
						agreement: input.agreement,
						customerId,
						initialTransactionId: transaction.id
					}
				: null,
			transaction
		};
	}
});
