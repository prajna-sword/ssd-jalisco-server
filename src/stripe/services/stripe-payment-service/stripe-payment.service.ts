import { BadRequestException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { ClientsService } from 'src/client/clients/clients.service';
import { BookingsService } from 'src/lodging/bookings/bookings.service';
import { BookingStatus } from 'src/lodging/bookings/dto/booking-constants';
import { BookingPayload } from 'src/lodging/bookings/dto/booking-payload.dto';
import { Booking } from 'src/lodging/bookings/entities/booking.entity';
import { Guest } from 'src/lodging/guests/entities/guest.entity';
import { GuestsService } from 'src/lodging/guests/guests.service';
import { RoomsService } from 'src/lodging/rooms/rooms.service';
import { PaymentStatuses, PaymentTypes } from 'src/payments/dto/payment-constants';
import { PaymentsService } from 'src/payments/payments.service';
import { StripeCustomerService } from 'src/stripe/services/stripe-customer-service/stripe-customer.service';
import { calcluateBookedRoomSubTotal, calculateApplicationFeeCentavos, calculateBookingTotalV2 } from 'src/util/booking-calculation.util';
import Stripe from 'stripe';
import { DataSource } from 'typeorm';

@Injectable()
export class StripePaymentService {
    private readonly stripe: Stripe;
    @Inject(RoomsService)
    private readonly roomService: RoomsService;
    @Inject(StripeCustomerService)
    private readonly customerService: StripeCustomerService;
    @Inject(GuestsService)
    private readonly guestsService: GuestsService;
    @Inject(BookingsService)
    private readonly bookingService: BookingsService;
    @Inject(PaymentsService)
    private readonly paymentService: PaymentsService;
    @Inject(ClientsService)
    private readonly clientService: ClientsService;

    constructor(private readonly dataSource: DataSource) {
        this.stripe = new Stripe(process.env.STRIPE_SECRET_KEY!, {
            apiVersion: process.env.STRIPE_API_VERSION as any, // Use your dashboard's pinned API version
        });
    }

    async generateCheckoutIntent(
        booking: BookingPayload
    ) {
        /** Calculate Room Total */
        const rooms = await this.roomService.findByClientPageId(booking.clientPageId);
        let totalAmount = calculateBookingTotalV2(booking.rooms, rooms);
        // TODO -- better calc
        const amountInCents = Math.round(totalAmount * 100);
        const feeAmountInCents = calculateApplicationFeeCentavos(amountInCents, 10);
        const netClientAmount = totalAmount - (feeAmountInCents / 100);


        /** Find or Create Guest Entity  */
        let existingGuest = await this.guestsService.findBookingGuest(booking);

        const client = await this.clientService.getByClientPageId(booking.clientPageId);

        if (!client || !client?.stripeAccountId) {
            throw new NotFoundException('The client record for this transaction does not exist.');
        }

        /** Create Customer & Guest if not exists */
        let customerId = existingGuest?.stripeCustId;
        if (!existingGuest || !customerId) {
            customerId = await this.customerService.createCustomer(
                booking.guest.guestName,
                booking.guest.emailAddress,
                booking.guest.phoneNumber
            );
            existingGuest = await this.guestsService.createBookingGuest(booking, customerId);
        }

        /** Create the payment intent to place hold */
        const intent = await this.stripe.paymentIntents.create({
            amount: amountInCents,
            currency: 'mxn',
            customer: customerId,
            capture_method: 'manual',
            setup_future_usage: 'off_session',
            automatic_payment_methods: {
                enabled: true,
            },
            transfer_data: {
                destination: client?.stripeAccountId as any, // Hotel's Express account
            },
            application_fee_amount: feeAmountInCents, // Your platform cut
        });

        const { savedBooking, savedPayment } = await this.dataSource.transaction(async (manager) => {
            const newBooking = await this.bookingService.createPendingBooking(
                booking,
                existingGuest.guestId,
                manager
            );

            const newPayment = await this.paymentService.createPending(
                newBooking.bookingId,
                existingGuest.guestId,
                intent.id,
                totalAmount as unknown as string,
                netClientAmount as unknown as string,
                manager,
            );

            return { savedBooking: newBooking, savedPayment: newPayment };
        });

        return {
            clientSecret: intent.client_secret,
            totalAmountUSD: totalAmount,
            bookingId: savedBooking.bookingUuid
        };
    } catch(error) {
        throw new BadRequestException(`Stripe Intent failed: ${(error as Error).message}`);
    }

    async getDraftBooking(bookingUuid: string): Promise<{ booking: Booking, clientSecret: string }> {
        const draftBooking = await this.bookingService.getDraftBooking(bookingUuid);
        if (!draftBooking) {
            throw new NotFoundException('No draft booking found for booking uuid: ' + bookingUuid);
        }

        if (draftBooking.bookingStatus !== BookingStatus.PENDING) {
            return { booking: draftBooking, clientSecret: '' }
        }

        const holdPayment = draftBooking.payments.find((p) => p.paymentType === PaymentTypes.ROOM_HOLD);
        if (!holdPayment) {
            throw new NotFoundException('Payment record not found for booking');
        }

        const paymentIntent = await this.stripe.paymentIntents.retrieve(
            holdPayment.paymentIntentId,
        );

        return {
            booking: draftBooking,
            clientSecret: paymentIntent.client_secret as any
        }
    }

    // 2. Capture funds at checkout (pass a smaller amount for partial capture)
    async captureHold(paymentIntentId: string, tabId: string, finalAmountInCentavos?: number): Promise<any> {
        const payment = await this.paymentService.findByPaymentIntentId(paymentIntentId);

        if (payment?.paymentType === PaymentTypes.BOOKING_CHARGE) {
            throw new BadRequestException('Hold can not be manually captured on a bookimg charge.');
        }

        await this.addPaymentIntentMetadata(
            paymentIntentId,
            {
                tabId,
                userId: 'temp-user'
            });
        return this.stripe.paymentIntents.capture(paymentIntentId, {
            ...(finalAmountInCentavos && { amount_to_capture: finalAmountInCentavos }),
        });
    }

    // 3. Release the hold completely if there are no incidentals
    async releaseHold(paymentIntentId: string, tabId: string): Promise<any> {
        const payment = await this.paymentService.findByPaymentIntentId(paymentIntentId);

        if (payment?.paymentType === PaymentTypes.BOOKING_CHARGE) {
            throw new BadRequestException('Hold can not be manually released on a bookimg charge.');
        }

        await this.addPaymentIntentMetadata(
            paymentIntentId,
            {
                cancelingTabId: tabId,
                cancelingUserId: 'temp-user',
                cancelingParty: 'host'
            });
        return this.stripe.paymentIntents.cancel(paymentIntentId);
    }

    async refundPayment(paymentIntentId: string, tabId: string, finalAmountInCentavos?: number): Promise<any> {
        const payment = await this.paymentService.findByPaymentIntentId(paymentIntentId);

        // TODO -- feature for refund without cancelation?
        if (payment?.paymentType === PaymentTypes.BOOKING_CHARGE) {
            throw new BadRequestException('Booking charge should be refunded by canceling booking.');
        }

        return await this.stripe.refunds.create({
            payment_intent: paymentIntentId,
            reason: 'requested_by_customer',
            metadata: {
                cancelingUserId: 'temp-user',
                cancelingTabId: tabId as any
            },
            amount: finalAmountInCentavos
        });
    }

    async addPaymentIntentMetadata(paymentIntentId: string, metadata: any): Promise<any> {
        await this.stripe.paymentIntents.update(paymentIntentId, {
            metadata
        });
    }

    // New Booking Actions
    async createBookingPayment(
        bookingId: string,
        amount: number,
        description: string,
        paymentMethodId: string,
        isHold: boolean,
        tabId: string
    ): Promise<any> {
        const booking = await this.bookingService.findOne(bookingId);
        const guest: Guest = booking?.guest as any;

        // if (!guest?.stripeCustId || (!guest?.paymentMethodId && !booking?.paymentMethodId)) {
        //     throw new InternalServerErrorException('Guest does not have a saved payment method on file.');
        // }

        try {
            // 2. Create and confirm the PaymentIntent immediately
            const paymentIntent = await this.stripe.paymentIntents.create(
                {
                    amount: amount * 100,
                    currency: 'mxn', // e.g. 'mxn'
                    customer: guest?.stripeCustId,
                    payment_method: paymentMethodId,
                    capture_method: isHold ? 'manual' : 'automatic_async',
                    off_session: true,
                    confirm: true,
                    description: description || `Incidental charge - Booking #${booking?.bookingUuid}`,
                    metadata: {
                        bookingId: booking?.bookingUuid as any,
                        guestId: guest?.guestId,
                        type: 'incidental',
                        tabId,
                        userId: 'temp-user'
                    },
                },
                // {
                //     idempotencyKey,
                // }
            );

            const payment = await this.paymentService.createBookingPayment(
                bookingId,
                booking?.guest.guestId as any,
                paymentIntent.id,
                amount as any,
                isHold
            )

            return { ok: true, paymentId: payment.paymentId };
        } catch (err) {
            // 4. Handle card declines & 3D Secure authentication challenges cleanly
            if (err instanceof Stripe.errors.StripeCardError) {
                return {
                    ok: false,
                    code: err.code, // e.g. 'card_declined', 'insufficient_funds', 'authentication_required'
                    message: err.message,
                };
            }
            throw err;
        }
    }

    async detachPaymentMethod(paymentMethodId: string): Promise<any> {
        // TODO -- prevent delete if only one exists
        return await this.stripe.paymentMethods.detach(paymentMethodId);
    }

    // Handle refunds here, booking changes in the webhook
    async cancelBooking(
        cancledByGuest: boolean,
        paymentIntentId: string,
        bookedRoomId?: string,
        cancelQuantity?: number,
        tabId?: string
    ): Promise<any> {
        const payment = await this.paymentService.findByPaymentIntentId(paymentIntentId);
        if (!payment) {
            throw new NotFoundException('Payment not found for payment intent id: ' + paymentIntentId);
        }

        const metadata = {
            bookedRoomId: bookedRoomId ?? '',
            cancelQuantity: cancelQuantity ?? 0,
            cancelingParty: cancledByGuest ? 'guest' : 'host',
            cancelingUserId: 'temp-user',
            cancelingTabId: tabId as any
        };

        if (payment.paymentStatus === PaymentStatuses.AUTHORIZED) {
            // Bookings marked canceled by payment intent canceled webhook
            await this.addPaymentIntentMetadata(paymentIntentId, metadata);
            const stripeResponse = await this.stripe.paymentIntents.cancel(paymentIntentId);
            return stripeResponse;
        } else if (payment.paymentStatus === PaymentStatuses.CAPTURED) {
            // full cancels use no amount which refunds the whole remaining amount by default
            let amount: number | undefined = undefined;
            if (bookedRoomId) {
                const bookedRoom = await this.bookingService.findOneBookedRoom(bookedRoomId);
                if (!bookedRoom) {
                    throw new NotFoundException('No booked room found for booked room id: ' + bookedRoomId);
                }
                if (cancelQuantity && cancelQuantity > (bookedRoom.roomQuantity - bookedRoom.canceledQuantity)) {
                    throw new BadRequestException('Quantity requested for cancelation is more than the quantity available to cancel: ' +
                        `requested: ${cancelQuantity} & available: ${bookedRoom.roomQuantity - bookedRoom.canceledQuantity}`
                    )
                }
                amount = calcluateBookedRoomSubTotal(bookedRoom, cancelQuantity);
            }
            // TODO -- bookings mark canceled (or partial cancel) in charge.refunded webhook
            const stripeResponse = await this.stripe.refunds.create({
                payment_intent: paymentIntentId,
                reason: 'requested_by_customer',
                metadata,
                amount
            });
            return stripeResponse;
        }
        else {
            throw new BadRequestException('Payment is not in a refundable status.');
        }
    }

}
