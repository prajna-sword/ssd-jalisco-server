import { Inject, Injectable, InternalServerErrorException, Logger } from '@nestjs/common';
import { Client } from 'src/client/clients/entities/client.entity';
import { BookingStatus } from 'src/lodging/bookings/dto/booking-constants';
import { BookedRoom } from 'src/lodging/bookings/entities/booked-room.entity';
import { Booking } from 'src/lodging/bookings/entities/booking.entity';
import { Guest, SavedPaymentMethod } from 'src/lodging/guests/entities/guest.entity';
import { PaymentStatuses, PaymentTypes } from 'src/payments/dto/payment-constants';
import { Payment } from 'src/payments/entities/payment.entity';
import { SseService } from 'src/sse/sse.service';
import { StripeWebhookEventEntity } from 'src/stripe/entities/stripe-webhook-event.entity';
import { StripeWebhookEvent } from 'src/stripe/models/stripe.constants';
import { isFullRefund } from 'src/util/booking-calculation.util';
import Stripe from 'stripe';
import { DataSource, Repository } from 'typeorm';

@Injectable()
export class StripeWebhooksService {
    private readonly stripe: Stripe;
    private readonly logger = new Logger(StripeWebhooksService.name);
    @Inject(SseService)
    private sseService: SseService;

    constructor(private readonly dataSource: DataSource) {
        this.stripe = new Stripe(process.env.STRIPE_SECRET_KEY!, {
            apiVersion: process.env.STRIPE_API_VERSION as any, // Use your dashboard's pinned API version
        });
    }

    async handleEvent(event: Stripe.Event): Promise<{ received: boolean, duplicate?: boolean }> {
        console.log(`Handling event: ${event.type}`);

        const queryRunner = this.dataSource.createQueryRunner();
        await queryRunner.connect();
        await queryRunner.startTransaction();

        try {
            // Claim the event ID
            await queryRunner.manager.insert(StripeWebhookEventEntity, {
                eventId: event.id,
                eventType: event.type,
                status: 'processing',
                payload: event as any
            });

            // Handles specific business logic for each event type
            await this.handleEventType(event, queryRunner);

            // 4. Mark processed & commit
            await queryRunner.manager.update(
                StripeWebhookEventEntity,
                { eventId: event.id },
                { status: 'processed', processedAt: new Date() },
            );

            await queryRunner.commitTransaction();
            return { received: true };

        } catch (err: any) {
            await queryRunner.rollbackTransaction();

            // Catch Postgres unique constraint violation (duplicate event)
            const pgErrorCode = err?.code || err?.driverError?.code;
            if (pgErrorCode === '23505') {
                this.logger.log(`Duplicate Stripe event ignored: ${event.id}`);
                return { received: true, duplicate: true };
            }

            this.logger.error(`Failed processing event ${event.id}`, err.stack);
            throw new InternalServerErrorException('Webhook processing failed');
        } finally {
            await queryRunner.release();
        }
    }

    async handleEventType(event: Stripe.Event, queryRunner: any): Promise<void> {
        switch (event.type as StripeWebhookEvent) {
            // ==========================================
            // 1. CHECKOUT SESSIONS (QR Code Flows)
            // ==========================================
            case StripeWebhookEvent.CHECKOUT_SESSION_COMPLETED:
                await this.handleCheckoutSessionCompleted(event, queryRunner);
                break;

            case StripeWebhookEvent.CHECKOUT_SESSION_EXPIRED:
                const expiredSession = event.data.object as Stripe.Checkout.Session;
                console.log(expiredSession);
                break;

            case StripeWebhookEvent.CHECKOUT_SESSION_ASYNC_PAYMENT_SUCCEEDED:
                const sessionPaymentSucceeded = event.data.object as Stripe.Checkout.Session;
                console.log(sessionPaymentSucceeded);
                break;

            case StripeWebhookEvent.CHECKOUT_SESSION_ASYNC_PAYMENT_FAILED:
                const sessionPaymentFailed = event.data.object as Stripe.Checkout.Session;
                console.log(sessionPaymentFailed);
                break;

            // ==========================================
            // 2. PAYMENT INTENTS (Holds, Captures, Releases & Incidentals)
            // ==========================================
            case StripeWebhookEvent.PAYMENT_INTENT_AMOUNT_CAPTURABLE_UPDATED:
                await this.handlePaymentIntentCaptureUpdate(event, queryRunner);
                break;

            case StripeWebhookEvent.PAYMENT_INTENT_SUCCEEDED:
                await this.handlePaymentIntentSuccess(event, queryRunner);
                break;

            case StripeWebhookEvent.PAYMENT_INTENT_CANCELED:
                await this.handlePaymentIntentCancel(event, queryRunner);
                break;

            case StripeWebhookEvent.PAYMENT_INTENT_PAYMENT_FAILED:
                await this.handlePaymentIntentFailure(event, queryRunner);
                break;

            // ==========================================
            // 3. CHARGES & REFUNDS (Post-Capture Disputes & Refunds)
            // ==========================================
            case StripeWebhookEvent.CHARGE_REFUNDED:
                // await this.handleChargeRefunded(event, queryRunner);
                break;

            case StripeWebhookEvent.REFUND_CREATED:
                await this.handleRefundCreated(event, queryRunner);
                break;

            case StripeWebhookEvent.CHARGE_DISPUTE_CREATED:
                await this.handleChargeDispute(event, queryRunner);
                break;

            case StripeWebhookEvent.CHARGE_DISPUTE_CLOSED:
                await this.handleChargeDisputeClosed(event, queryRunner);
                break;

            // ==========================================
            // 4. CUSTOMERS & SAVED PAYMENT METHODS (Cards on File)
            // ==========================================
            case StripeWebhookEvent.PAYMENT_METHOD_ATTACHED:
                await this.handlePaymentMethodAttached(event, queryRunner);
                break;

            case StripeWebhookEvent.PAYMENT_METHOD_DETACHED:
                await this.handlePaymentMethodDetached(event, queryRunner);
                break;

            case StripeWebhookEvent.PAYMENT_METHOD_AUTOMATICALLY_UPDATED:
                await this.handlePaymentMethodUpdated(event, queryRunner);
                break;

            case StripeWebhookEvent.CUSTOMER_UPDATED:
                await this.handleCustomerUpdated(event, queryRunner);
                break;

            // ==========================================
            // 5. CONNECT ACCOUNTS (Express Client Onboarding - Connect Scope)
            // ==========================================
            case StripeWebhookEvent.ACCOUNT_UPDATED:
                await this.handleAccountUpdate(event, queryRunner);
                break;
            case StripeWebhookEvent.ACCOUNT_APPLICATION_DEAUTHORIZED:
                await this.handleAccountDeauthorized(event, queryRunner);
                break;
            case StripeWebhookEvent.CAPABILITY_UPDATED:
                const capability = event.data.object as Stripe.Capability;
                console.log(capability);
                break;

            // ==========================================
            // 6. TRANSFERS & PAYOUTS (Splitting Funds & Partial Payouts)
            // ==========================================
            case StripeWebhookEvent.TRANSFER_CREATED:
                const transferCreated = event.data.object as Stripe.Transfer;
                console.log(transferCreated);
                break;

            case StripeWebhookEvent.TRANSFER_UPDATED:
                const transferUpdated = event.data.object as Stripe.Transfer;
                console.log(transferUpdated);
                break;

            case StripeWebhookEvent.TRANSFER_REVERSED:
                const transferReverse = event.data.object as Stripe.Transfer;
                console.log(transferReverse);
                break;

            case StripeWebhookEvent.PAYOUT_CREATED:
                const payoutCreated = event.data.object as Stripe.Payout;
                console.log(payoutCreated);
                break;

            case StripeWebhookEvent.PAYOUT_PAID:
                const payoutPaid = event.data.object as Stripe.Payout;
                console.log(payoutPaid);
                break;

            case StripeWebhookEvent.PAYOUT_FAILED:
                const payoutFailed = event.data.object as Stripe.Payout;
                console.log(payoutFailed);
                break;

            case StripeWebhookEvent.PAYOUT_CANCELED:
                const payoutCanceled = event.data.object as Stripe.Payout;
                console.log(payoutCanceled);
                break;

            default:
                console.log(`Unhandled event: ${event.type}`);
                break;
        }
    }

    async handlePaymentMethodAttached(event: Stripe.Event, queryRunner: any): Promise<void> {
        const pm = event.data.object as Stripe.PaymentMethod;
        if (!pm.customer) {
            return
        }

        const guestRepo = queryRunner.manager.getRepository(Guest);

        const guest = await guestRepo.findOneBy({
            stripeCustId: pm.customer as string,
        });
        if (!guest) {
            return;
        }

        // 1. Idempotency check: exact same pm_... ID already processed
        if (guest.paymentMethods.some((item) => item.id === pm.id)) {
            return;
        }

        const incomingFingerprint = pm.card?.fingerprint;

        // 2. Check if an older pm_... exists for the exact same physical card
        const existingDuplicate = incomingFingerprint
            ? guest.paymentMethods.find((item) => item.fingerprint === incomingFingerprint)
            : undefined;

        let label: string | undefined;

        if (pm.type === 'us_bank_account' && pm.us_bank_account) {
            label = `${pm.us_bank_account.bank_name} •••• ${pm.us_bank_account.last4}`;
        } else if (pm.type === 'link' && pm.link?.email) {
            label = `Link (${pm.link.email})`;
        }


        const newSummary: SavedPaymentMethod = {
            id: pm.id,
            fingerprint: incomingFingerprint as any,
            type: pm.type,
            brand: pm.card?.brand,
            last4: pm.card?.last4,
            exp_month: pm.card?.exp_month,
            exp_year: pm.card?.exp_year,
            label,
            // Inherit default status if replacing an existing card; otherwise default if list is empty
            is_default: existingDuplicate
                ? existingDuplicate.is_default
                : guest.paymentMethods.length === 0,
        };

        if (existingDuplicate) {
            // Swap out the old card entry for the new one
            guest.paymentMethods = guest.paymentMethods.map((item) =>
                item.id === existingDuplicate.id ? newSummary : item
            );
            await guestRepo.save(guest);

            // Detach the old duplicate in Stripe so the customer record stays clean
            await this.stripe.paymentMethods.detach(existingDuplicate.id);
        } else {
            // Brand-new card: append to the array
            guest.paymentMethods = [...guest.paymentMethods, newSummary];
            await guestRepo.save(guest);
        }

    }

    async handlePaymentMethodDetached(event: Stripe.Event, queryRunner: any): Promise<void> {
        const pm = event.data.object as Stripe.PaymentMethod;
        const previousCustomerId = (event.data.previous_attributes as any)?.customer;
        if (!previousCustomerId) {
            return
        }

        const guestRepo = queryRunner.manager.getRepository(Guest);

        const guest = await guestRepo.findOneBy({
            stripeCustId: previousCustomerId,
        });
        if (!guest) {
            return;
        }

        guest.paymentMethods = guest.paymentMethods.filter(
            (item) => item.id !== pm.id
        );
        await guestRepo.save(guest);
    }

    async handlePaymentMethodUpdated(event: Stripe.Event, queryRunner: any): Promise<void> {
        const pm = event.data.object as Stripe.PaymentMethod;
        if (!pm.customer) {
            return;
        }

        const customerId =
            typeof pm.customer === 'string' ? pm.customer : pm.customer.id;

        const guestRepo = queryRunner.manager.getRepository(Guest);

        const guest = await guestRepo.findOneBy({
            stripeCustId: customerId,
        });
        if (!guest) {
            return;
        }

        // Update expiration/last4/brand if the card exists in the array
        const hasMatch = guest.paymentMethods.some((item) => item.id === pm.id);
        if (hasMatch) {
            let label: string | undefined;

            if (pm.type === 'us_bank_account' && pm.us_bank_account) {
                label = `${pm.us_bank_account.bank_name} •••• ${pm.us_bank_account.last4}`;
            } else if (pm.type === 'link' && pm.link?.email) {
                label = `Link (${pm.link.email})`;
            }

            guest.paymentMethods = guest.paymentMethods.map((item) =>
                item.id === pm.id
                    ? {
                        ...item,
                        brand: pm.card?.brand ?? item.brand,
                        last4: pm.card?.last4 ?? item.last4,
                        exp_month: pm.card?.exp_month ?? item.exp_month,
                        exp_year: pm.card?.exp_year ?? item.exp_year,
                        label
                    }
                    : item
            );
            await guestRepo.save(guest);
        }
    }

    async handleCustomerUpdated(event: Stripe.Event, queryRunner: any): Promise<void> {
        const customer = event.data.object as Stripe.Customer;
        const previousAttributes = event.data.previous_attributes as
            | Partial<Stripe.Customer>
            | undefined;

        // Only run DB queries if invoice_settings (default payment method) actually changed
        if (!previousAttributes?.invoice_settings) {
            return;
        }
        const guestRepo = queryRunner.manager.getRepository(Guest);

        const guest = await guestRepo.findOneBy({
            stripeCustId: customer.id,
        });
        if (!guest) {
            return;
        }

        const defaultPm = customer.invoice_settings?.default_payment_method;
        const defaultPmId =
            typeof defaultPm === 'string' ? defaultPm : defaultPm?.id ?? null;

        guest.paymentMethods = guest.paymentMethods.map((item) => ({
            ...item,
            is_default: item.id === defaultPmId,
        }));

        await guestRepo.save(guest);
    }

    async handleCheckoutSessionCompleted(event: Stripe.Event, queryRunner: any): Promise<void> {
        const session: Stripe.Checkout.Session = event.data.object as Stripe.Checkout.Session;
        const userId = session.metadata?.userId;
        const tabId = session.metadata?.tabId;
        const checkoutSessionId: string = session.id; // "cs_..."

        // 1. Check if the payment actually succeeded
        if (session.payment_status !== 'paid') {
            // e.g., 'unpaid' (waiting on OXXO/SPEI) or 'no_payment_required'
            // TOOD -- insert pending record if async methods enabled
            if (session.payment_status === 'no_payment_required') {
                if (userId && tabId) {
                    await this.sseService.sendToTab(userId, tabId, {
                        checkoutSessionId,
                        status: PaymentStatuses.COMPLETE
                    });
                }
            }
            return;
        }

        const paymentIntentId: string | null =
            typeof session.payment_intent === 'string'
                ? session.payment_intent
                : session.payment_intent?.id ?? null;
        const amountTotal: number = session.amount_total ?? 0;
        let amountInPesos: string = (amountTotal / 100) as any;
        const paymentRepo: Repository<Payment> = queryRunner.manager.getRepository(Payment);

        const clientPageId = session.metadata?.clientPageId;
        const paymentType = session.metadata?.paymentType;

        // TODO -- commission on these?
        await paymentRepo.save({
            paymentType: PaymentTypes.CUSTOMER_PURCHASE,
            clientPageId: clientPageId as any,
            intentAmount: amountInPesos,
            capturedAmount: amountInPesos,
            netClientAmount: amountInPesos,
            paymentIntentId: paymentIntentId as any,
            checkoutSessionId: checkoutSessionId as any,
            paymentStatus: PaymentStatuses.CAPTURED
        });

        if (userId && tabId) {
            await this.sseService.sendToTab(userId, tabId, {
                checkoutSessionId,
                status: PaymentStatuses.CAPTURED
            });
        }
    }

    async handleCheckoutSessionExpired(event: Stripe.Event, queryRunner: any): Promise<void> {
        // TODO -- fire a message to the tab that generated the QR code in case it's still open
    }

    async handleCheckoutSessionAsyncSuccess(event: Stripe.Event, queryRunner: any): Promise<void> {
        // TODO if async methods enabled
    }

    async handleCheckoutSessionAsyncFailure(event: Stripe.Event, queryRunner: any): Promise<void> {
        // TODO if async methods enabled
    }

    async handlePaymentIntentCaptureUpdate(event: Stripe.Event, queryRunner: any): Promise<void> {
        const pi = event.data.object as Stripe.PaymentIntent;
        const paymentMethodId =
            typeof pi.payment_method === 'string'
                ? pi.payment_method
                : pi.payment_method?.id;

        const paymentRepo = queryRunner.manager.getRepository(Payment);
        const bookingRepo = queryRunner.manager.getRepository(Booking);

        const payment = await paymentRepo.findOne({
            where: {
                paymentIntentId: pi.id
            },
            relations: {
                booking: {
                    guest: true
                }
            }
        });

        if (!payment) {
            // TODO??
            return;
        }

        payment.paymentStatus = PaymentStatuses.AUTHORIZED;
        await paymentRepo.save(payment);

        // Handle incidentals differently
        if (payment.paymentType === PaymentTypes.BOOKING_CHARGE) {
            payment.booking.bookingStatus = BookingStatus.CONFIRMED;
            payment.booking.paymentMethodId = paymentMethodId;
            await bookingRepo.save(payment.booking);
        }

        const tabId = pi.metadata.tabId;
        const userId = pi.metadata.userId;
        if (userId && tabId) {
            await this.sseService.sendToTab(userId, tabId, {
                paymentIntentId: pi.id,
                status: PaymentStatuses.AUTHORIZED
            });
        }
    }

    async handlePaymentIntentSuccess(event: Stripe.Event, queryRunner: any): Promise<void> {
        const pi = event.data.object as Stripe.PaymentIntent;
        const paymentMethodId =
            typeof pi.payment_method === 'string'
                ? pi.payment_method
                : pi.payment_method?.id;

        const paymentRepo = queryRunner.manager.getRepository(Payment);
        const bookingRepo = queryRunner.manager.getRepository(Booking);

        const payment = await paymentRepo.findOne({
            where: { paymentIntentId: pi.id },
            relations: {
                booking: true
            },
        });

        if (!payment) {
            return;
        }

        // 1. Idempotency check: skip if we already processed this capture
        if (payment.paymentStatus === PaymentStatuses.CAPTURED) {
            return;
        }

        // 2. Mark Payment as CAPTURED and record actual settled amount
        payment.paymentStatus = PaymentStatuses.CAPTURED;
        payment.capturedAmount = (pi.amount_received / 100) as unknown as string; // Great if you ever do partial captures
        payment.failureReason = null;
        await paymentRepo.save(payment);

        // 3. If this was the main room hold, ensure Booking is CONFIRMED & card is saved
        if (payment.paymentType === PaymentTypes.BOOKING_CHARGE && payment.booking) {
            let bookingChanged = false;

            if (payment.booking.bookingStatus !== BookingStatus.CONFIRMED) {
                payment.booking.bookingStatus = BookingStatus.CONFIRMED;
                bookingChanged = true;
            }

            if (!payment.booking.stripePaymentMethodId && paymentMethodId) {
                payment.booking.stripePaymentMethodId = paymentMethodId;
                bookingChanged = true;
            }

            if (bookingChanged) {
                await bookingRepo.save(payment.booking);
            }
        }

        const tabId = pi.metadata.tabId;
        const userId = pi.metadata.userId;
        if (userId && tabId) {
            await this.sseService.sendToTab(userId, tabId, {
                paymentIntentId: pi.id,
                status: PaymentStatuses.CAPTURED
            });
        }
    }

    async handlePaymentIntentCancel(event: Stripe.Event, queryRunner: any): Promise<void> {
        const pi = event.data.object as Stripe.PaymentIntent;

        // Use metadata to update bookedRooms & send SSE
        const bookedRoomId = pi.metadata.bookedRoomId;
        const cancelQuantity: number = pi.metadata.cancelQuantity as any;
        const cancelingParty = pi.metadata.cancelingParty;
        const cancelingUserId = pi.metadata.cancelingUserId;
        const cancelingTabId = pi.metadata.cancelingTabId;

        const paymentRepo = queryRunner.manager.getRepository(Payment);
        const bookingRepo = queryRunner.manager.getRepository(Booking);
        const bookedRoomRepo: Repository<BookedRoom> = queryRunner.manager.getRepository(BookedRoom);

        const payment = await paymentRepo.findOne({
            where: { paymentIntentId: pi.id },
            relations: {
                booking: {
                    bookedRooms: true
                }
            },
        });

        if (!payment || payment.paymentStatus === PaymentStatuses.CANCELED) {
            return;
        }

        const wasPreviouslyAuthorized = payment.paymentStatus === PaymentStatuses.AUTHORIZED;

        // 1. Mark the Payment as CANCELED and store why
        payment.paymentStatus = PaymentStatuses.CANCELED;
        payment.failureReason = pi.cancellation_reason || PaymentStatuses.CANCELED; // e.g. 'requested_by_customer', 'abandoned', 'automatic'
        await paymentRepo.save(payment);

        // 2. Update the parent Booking if this was the main room hold
        if (payment.paymentType === PaymentTypes.BOOKING_CHARGE && payment.booking) {
            if (pi.cancellation_reason === 'automatic' && wasPreviouslyAuthorized) {
                // CRITICAL ALERT: Your 5-day cron missed a confirmed hold and it expired at Day 7!
                payment.booking.bookingStatus = BookingStatus.HOLD_EXPIRED;
                // TODO: Trigger an internal alert / email to staff so you can charge their saved card off-session!
            } else {
                // Guest canceled before capture OR abandoned checkout
                payment.booking.bookingStatus = BookingStatus.CANCELED;
                payment.booking.cancelingParty = cancelingParty as any;
            }

            await bookingRepo.save(payment.booking);
        }

        let bookedRooms: BookedRoom[] = payment.booking.bookedRooms;

        if (bookedRoomId) {
            bookedRooms = bookedRooms.filter(br => br.bookedRoomId === bookedRoomId);
        }

        const updatedRooms = bookedRooms.map(room => {
            return {
                ...room,
                cancelingParty: cancelingParty as any,
                canceledQuantity: cancelQuantity && cancelQuantity > 0 ? cancelQuantity : room.roomQuantity,
                isCanceled: true
            }
        })

        await bookedRoomRepo.save(updatedRooms);

        if (cancelingUserId && cancelingTabId) {
            await this.sseService.sendToTab(cancelingUserId, cancelingTabId, {
                paymentIntentId: pi.id,
                status: PaymentStatuses.CANCELED
            });
        }
    }

    async handlePaymentIntentFailure(event: Stripe.Event, queryRunner: any): Promise<void> {
        const pi = event.data.object as Stripe.PaymentIntent;
        const errorMessage = pi.last_payment_error?.message || 'Payment failed';
        const declineCode = pi.last_payment_error?.decline_code;

        const paymentRepo = queryRunner.manager.getRepository(Payment);

        const payment = await paymentRepo.findOne({
            where: { paymentIntentId: pi.id },
            relations: {
                booking: true
            },
        });

        if (!payment) {
            return;
        }

        if (payment.paymentType === PaymentTypes.INCIDENTAL_CHARGE) {
            // Off-session incidental failed -> mark FAILED and alert hotel staff / email guest
            payment.paymentStatus = PaymentStatuses.FAILED;
            payment.failureReason = `${declineCode || 'error'}: ${errorMessage}`;
            await paymentRepo.save(payment);
        } else {
            // Initial BOOKING_CHARGE failed -> keep Payment & Booking as PENDING so guest can retry
            payment.failureReason = `${declineCode || 'error'}: ${errorMessage}`;
            await paymentRepo.save(payment);
        }
    }

    async handleChargeRefunded(event: Stripe.Event, queryRunner: any): Promise<void> {
        // TODO --  not necessary with current payment methods since refund created has metadata
        // implement for async payment methods
    }

    async handleRefundCreated(event: Stripe.Event, queryRunner: any): Promise<void> {
        const refund = event.data.object as Stripe.Refund;

        const paymentIntentId = refund.payment_intent;    // e.g., "pi_3P9..." (string | Stripe.PaymentIntent | null)

        // 3. Financial Details
        const amountRefunded = refund.amount;             // Integer in smallest currency unit (e.g., 1000 = $10.00)
        const currency = refund.currency;                 // 3-letter ISO code, e.g., "usd", "mxn"

        // 4. Status & Failure Info
        const status = refund.status;                     // "succeeded" | "pending" | "failed" | "canceled" | "requires_action" | null
        const reason = refund.reason;                     // "duplicate" | "fraudulent" | "requested_by_customer" | null
        const failureReason = refund.failure_reason;

        // Use metadata to update bookedRooms & send SSE
        const bookedRoomId = refund.metadata?.bookedRoomId;
        const cancelQuantity: number = refund.metadata?.cancelQuantity as any;
        const cancelingParty = refund.metadata?.cancelingParty;
        const cancelingUserId = refund.metadata?.cancelingUserId;
        const cancelingTabId = refund.metadata?.cancelingTabId;

        if (!paymentIntentId) {
            return;
        }

        if (status !== 'succeeded') {
            if (cancelingUserId && cancelingTabId) {
                await this.sseService.sendToTab(cancelingUserId, cancelingTabId, {
                    refundId: refund.id,
                    paymentIntentId,
                    status,
                    failureReason
                });
            }
            return;
        }

        const paymentRepo = queryRunner.manager.getRepository(Payment);
        const bookingRepo = queryRunner.manager.getRepository(Booking);
        const bookedRoomRepo: Repository<BookedRoom> = queryRunner.manager.getRepository(BookedRoom);

        const payment = await paymentRepo.findOne({
            where: { paymentIntentId },
            relations: {
                booking: {
                    bookedRooms: true
                }
            },
        });

        if (!payment) {
            return;
        }

        // 1. Idempotency check: skip if we already processed this exact refunded amount
        if (payment.amountRefunded === amountRefunded) {
            return;
        }

        const isRefunded: boolean = isFullRefund(amountRefunded, payment);

        // 2. Update Payment status & cumulative refunded amount
        payment.refundedAmount = amountRefunded / 100;
        payment.paymentStatus = isRefunded ? PaymentStatuses.REFUNDED : PaymentStatuses.PARTIALLY_REFUNDED;
        await paymentRepo.save(payment);

        // 3. Only mark the Booking as REFUNDED if the main room charge was 100% refunded
        if (payment.paymentType === PaymentTypes.BOOKING_CHARGE && payment.booking) {
            if (isRefunded) {
                payment.booking.bookingStatus = BookingStatus.CANCELED;
                payment.booking.cancelingParty = cancelingParty;
                await bookingRepo.save(payment.booking);
            }

            let bookedRooms: BookedRoom[] = payment.booking.bookedRooms;

            if (bookedRoomId) {
                bookedRooms = bookedRooms.filter(br => br.bookedRoomId === bookedRoomId);
            }

            const updatedRooms = bookedRooms.map(room => {
                const isRoomCanceled = (!cancelQuantity || cancelQuantity === 0)
                    || room.roomQuantity === (cancelQuantity + room.canceledQuantity)
                return {
                    ...room,
                    cancelingParty: cancelingParty as any,
                    canceledQuantity: cancelQuantity && cancelQuantity > 0 ? cancelQuantity : room.roomQuantity,
                    isCanceled: isRoomCanceled
                }
            })

            await bookedRoomRepo.save(updatedRooms);
        }

        if (cancelingUserId && cancelingTabId) {
            await this.sseService.sendToTab(cancelingUserId, cancelingTabId, {
                paymentIntentId: paymentIntentId,
                status: PaymentStatuses.REFUNDED
            });
        }
    }

    async handleChargeDispute(event: Stripe.Event, queryRunner: any): Promise<void> {
        const dispute = event.data.object as Stripe.Dispute;
        const paymentIntentId =
            typeof dispute.payment_intent === 'string'
                ? dispute.payment_intent
                : dispute.payment_intent?.id;

        if (!paymentIntentId) {
            return;
        };

        const paymentRepo = queryRunner.manager.getRepository(Payment);
        const bookingRepo = queryRunner.manager.getRepository(Booking);

        const payment = await paymentRepo.findOne({
            where: { paymentIntentId: paymentIntentId },
            relations: {
                booking: {
                    guest: true
                }
            },
        });

        if (!payment) {
            return;
        }

        // 1. Idempotency check
        if (payment.paymentStatus === PaymentStatuses.DISPUTED) {
            return;
        }

        const evidenceDueBy = dispute.evidence_details?.due_by
            ? new Date(dispute.evidence_details.due_by * 1000)
            : null;

        // 2. Mark Payment as DISPUTED and save dispute metadata
        payment.paymentStatus = PaymentStatuses.DISPUTED;
        payment.disputeId = dispute.id; // Useful for matching later or submitting evidence via API
        payment.failureReason = `Dispute (${dispute.reason})${evidenceDueBy ? ` - Evidence due by ${evidenceDueBy.toISOString()}` : ''
            }`;
        await paymentRepo.save(payment);

        // 3. Flag the parent Booking as DISPUTED (applies whether it's BOOKING_CHARGE or INCIDENTAL)
        if (payment.booking && payment.booking.bookingStatus !== BookingStatus.DISPUTED) {
            payment.booking.bookingStatus = BookingStatus.DISPUTED;
            await bookingRepo.save(payment.booking);
        }

        // TODO -- disable guest?
        // TODO -- send notification
    }

    async handleChargeDisputeClosed(event: Stripe.Event, queryRunner: any): Promise<void> {
        const dispute = event.data.object as Stripe.Dispute;
        const paymentIntentId =
            typeof dispute.payment_intent === 'string'
                ? dispute.payment_intent
                : dispute.payment_intent?.id;

        if (!paymentIntentId) {
            return;
        }

        const paymentRepo = queryRunner.manager.getRepository(Payment);
        const bookingRepo = queryRunner.manager.getRepository(Booking);

        const payment = await paymentRepo.findOne({
            where: { paymentIntentId: paymentIntentId },
            relations: {
                booking: true
            },
        });

        if (!payment) {
            return;
        }

        const isWon = dispute.status === 'won' || dispute.status === 'warning_closed';

        // 1. Idempotency check
        if (isWon && payment.paymentStatus === PaymentStatuses.CAPTURED) {
            return;
        }
        if (!isWon && payment.paymentStatus === PaymentStatuses.DISPUTE_LOST) {
            return;
        }

        // 2. Update Payment based on final verdict
        if (isWon) {
            payment.paymentStatus = payment.amountRefunded > 0 ? PaymentStatuses.PARTIALLY_REFUNDED : PaymentStatuses.CAPTURED;
            payment.failureReason = null;
        } else {
            // dispute.status === 'lost'
            payment.paymentStatus = PaymentStatuses.DISPUTE_LOST;
            payment.failureReason = `Dispute lost (${dispute.reason})`;
        }

        await paymentRepo.save(payment);

        // 3. Update parent Booking status
        if (payment.booking && payment.booking.bookingStatus === BookingStatus.DISPUTED) {
            if (isWon) {
                // TODO: Restore booking status (or check if checkoutDate < now to set 'COMPLETED')
                payment.booking.bookingStatus = BookingStatus.CONFIRMED;
            } else {
                payment.booking.bookingStatus = BookingStatus.DISPUTE_LOST;
            }

            await bookingRepo.save(payment.booking);
        }
    }

    async handleAccountUpdate(event: Stripe.Event, queryRunner: any): Promise<void> {
        const account = event.data.object as Stripe.Account;
        await queryRunner.manager.update(Client,
            { stripeAccountId: account.id },
            {
                stripePayoutsEnabled: account.payouts_enabled,
                stripeChargesEnabled: account.charges_enabled,
                stripeOnboardingComplete: account.details_submitted,
                stripeRequirementsDue: account.requirements?.currently_due || [],
                disabledReason: account.requirements?.disabled_reason || null,
                stripeAccountClosed: false,
            });
    }

    async handleAccountDeauthorized(event: Stripe.Event, queryRunner: any): Promise<void> {
        const closedAccountId = event.account;
        await queryRunner.manager.update(Client,
            { stripeAccountId: closedAccountId },
            {
                stripePayoutsEnabled: false,
                stripeChargesEnabled: false,
                stripeOnboardingComplete: false,
                stripeAccountClosed: true,
                stripeRequirementsDue: [],
                disabledReason: 'closed_by_user'
            });
    }
}
