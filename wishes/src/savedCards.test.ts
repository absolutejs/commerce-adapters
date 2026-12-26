import { describe, expect, test } from 'bun:test';
import { WishesTransactionError, createWishesPayment } from './index';

/** A gateway that keeps the documented rules: tokens work once, a vault id
 *  must exist, and a follow-up charge must name the first transaction made
 *  under the same agreement. */
const createGateway = () => {
	const tokens = new Set(['tok-1', 'tok-2']);
	const vault = new Map<string, string>();
	const firsts = new Map<string, string>();
	const sent: URLSearchParams[] = [];
	let next = 1000;
	let forgetful = false;
	const answer = (fields: Record<string, string>) =>
		new Response(new URLSearchParams(fields).toString());
	const refuse = (responsetext: string) =>
		answer({ response: '3', response_code: '300', responsetext });
	const handle = (form: URLSearchParams) => {
		const id = form.get('customer_vault_id') ?? '';
		const action = form.get('customer_vault');
		if (action === 'delete_customer')
			return vault.delete(id)
				? answer({ response: '1', response_code: '100', responsetext: 'Customer Deleted' })
				: refuse('Invalid Customer Vault Id');
		const agreement = form.get('billing_method') ?? 'unscheduled';
		const token = form.get('payment_token');
		if (token && !tokens.delete(token)) return refuse('Invalid Payment Token');
		if (action === 'add_customer' && vault.has(id)) return refuse('Duplicate Customer Vault Id');
		if (action === 'update_customer' && !vault.has(id)) return refuse('Invalid Customer Vault Id');
		if (!token && !vault.has(id)) return refuse('Invalid Customer Vault Id');
		if (form.get('stored_credential_indicator') === 'used' &&
			firsts.get(form.get('initial_transaction_id') ?? '') !== agreement)
			return refuse('Invalid initial_transaction_id');
		if (form.get('amount') === '0.50')
			return answer({ response: '2', response_code: '200', responsetext: 'DECLINE' });
		next += 1;
		const transactionid = String(next);
		if (form.get('stored_credential_indicator') === 'stored') firsts.set(transactionid, agreement);
		const kept = Boolean(action) && !forgetful;
		if (kept) vault.set(id, token ?? '');

		return answer({
			orderid: form.get('orderid') ?? '',
			response: '1',
			response_code: '100',
			responsetext: 'SUCCESS',
			transactionid,
			...(kept || !action ? { customer_vault_id: id } : {})
		});
	};
	const payment = createWishesPayment({
		fetch: async (_input, init) => {
			const form = new URLSearchParams(String(init?.body));
			sent.push(form);

			return handle(form);
		},
		privateKey: 'sk_test',
		publicKey: 'pk_test'
	});

	return {
		forget: () => {
			forgetful = true;
		},
		last: () => Object.fromEntries(sent.at(-1) ?? []),
		payment,
		sent,
		vault
	};
};
const save = {
	agreement: 'recurring',
	customerId: 'acct-1',
	idempotencyKey: 'start-1',
	paymentToken: 'tok-1'
} as const;
const outcomeOf = async (work: Promise<unknown>) => {
	const failure = await work.then(
		() => null,
		(error: unknown) => error
	);

	return failure instanceof WishesTransactionError ? failure.outcome : failure;
};

describe('Saved cards', () => {
	test('the first month is paid and the card kept in one step, then renewals charge it', async () => {
		const { last, payment } = createGateway();
		const { card, transaction } = await payment.saveCard({
			...save,
			charge: { amountCents: 9900, description: 'First month' }
		});
		expect(last()).toMatchObject({
			amount: '99.00',
			billing_method: 'recurring',
			customer_vault: 'add_customer',
			initiated_by: 'customer',
			stored_credential_indicator: 'stored',
			type: 'sale'
		});
		if (!card) throw new Error('The card was not kept');
		expect(card.initialTransactionId).toBe(transaction.id);
		const renewal = await payment.chargeSavedCard({
			amountCents: 45085,
			card,
			idempotencyKey: 'renew:2027-02',
			initiatedBy: 'merchant'
		});
		expect(renewal.succeeded).toBe(true);
		expect(last()).toMatchObject({
			amount: '450.85',
			billing_method: 'recurring',
			customer_vault_id: 'acct-1',
			initial_transaction_id: transaction.id,
			initiated_by: 'merchant',
			orderid: 'renew:2027-02',
			stored_credential_indicator: 'used'
		});
		expect(last()).not.toHaveProperty('payment_token');
	});

	test('a card can be kept without a payment', async () => {
		const { last, payment } = createGateway();
		const { card } = await payment.saveCard({ ...save, agreement: 'unscheduled' });
		expect(card?.agreement).toBe('unscheduled');
		expect(last().type).toBe('validate');
		expect(last()).not.toHaveProperty('amount');
		expect(last()).not.toHaveProperty('billing_method');
	});

	test('a new card takes the old one\'s place and its own first transaction', async () => {
		const { last, payment } = createGateway();
		const first = await payment.saveCard(save);
		const second = await payment.saveCard({
			...save,
			idempotencyKey: 'swap-1',
			paymentToken: 'tok-2',
			replace: true
		});
		expect(last().customer_vault).toBe('update_customer');
		expect(second.card?.initialTransactionId).not.toBe(first.card?.initialTransactionId);
	});

	test('a payment that went through is reported even when the card was not kept', async () => {
		const { forget, payment } = createGateway();
		forget();
		const paid = await payment.saveCard({ ...save, charge: { amountCents: 9900 } });
		expect(paid.card).toBeNull();
		expect(paid.transaction.succeeded).toBe(true);
	});

	test('a card that was not kept, with nothing paid, is a failure', async () => {
		const { forget, payment } = createGateway();
		forget();
		expect(await outcomeOf(payment.saveCard(save))).toBe('unknown');
	});

	test('a declined renewal says declined', async () => {
		const { payment } = createGateway();
		const { card } = await payment.saveCard(save);
		if (!card) throw new Error('The card was not kept');
		expect(
			await outcomeOf(
				payment.chargeSavedCard({ amountCents: 50, card, idempotencyKey: 'r1', initiatedBy: 'merchant' })
			)
		).toBe('declined');
	});

	test('a removed card is gone and can no longer be charged', async () => {
		const { payment, vault } = createGateway();
		const { card } = await payment.saveCard(save);
		if (!card) throw new Error('The card was not kept');
		await payment.removeSavedCard('acct-1');
		expect(vault.size).toBe(0);
		expect(
			await outcomeOf(
				payment.chargeSavedCard({ amountCents: 9900, card, idempotencyKey: 'r1', initiatedBy: 'merchant' })
			)
		).toBe('unknown');
		expect(await outcomeOf(payment.removeSavedCard('acct-1'))).toBe('unknown');
	});

	test('nothing is sent for a zero amount or an unsafe id', async () => {
		const { payment, sent } = createGateway();
		const card = { agreement: 'recurring', customerId: 'acct-1', initialTransactionId: '1001' } as const;
		for (const amountCents of [0, -1, 1.5])
			await expect(
				payment.chargeSavedCard({ amountCents, card, idempotencyKey: 'r1', initiatedBy: 'merchant' })
			).rejects.toThrow('positive');
		await expect(payment.saveCard({ ...save, customerId: 'a b' })).rejects.toThrow('customer id');
		await expect(payment.removeSavedCard('')).rejects.toThrow('customer id');
		expect(sent).toHaveLength(0);
	});
});
