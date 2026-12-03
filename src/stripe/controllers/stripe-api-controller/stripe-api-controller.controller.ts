import { Body, Controller, Delete, Get, Headers, Inject, Param, Post, Query } from '@nestjs/common';
import * as bookingPayloadDto from 'src/lodging/bookings/dto/booking-payload.dto';
import { StripeCheckoutSessionService } from 'src/stripe/services/stripe-checkout-session-service/stripe-checkout-session.service';
import { StripeConnectService } from 'src/stripe/services/stripe-connect-service/stripe-connect.service';
import { StripeCustomerService } from 'src/stripe/services/stripe-customer-service/stripe-customer.service';
import { StripePaymentService } from 'src/stripe/services/stripe-payment-service/stripe-payment.service';
import { TAB_ID_HEADER } from 'src/util/app-constants';

@Controller('stripe')
export class StripeApiController {
    @Inject(StripePaymentService)
    private readonly stripePaymentService: StripePaymentService;
    @Inject(StripeCheckoutSessionService)
    private readonly stripeCheckoutSessionService: StripeCheckoutSessionService;
    @Inject(StripeConnectService)
    private readonly stripeConnectService: StripeConnectService;
    @Inject(StripeCustomerService)
    private readonly stripeCustomerService: StripeCustomerService;

    @Post('/create-intent')
    async createIntent(
        @Body() body: bookingPayloadDto.BookingPayload
    ) {
        return await this.stripePaymentService.generateCheckoutIntent(body);
    }

    @Post('/checkout-session')
    async createQrSession(
        @Body() body: {
            guestId?: string;
            amount?: number;
            productName?: string;
            clientPageId: string;
            checkoutType: string;
        },
        @Headers(TAB_ID_HEADER) tabId: string) {
        return this.stripeCheckoutSessionService.createCheckoutSession(
            tabId,
            body.clientPageId,
            body.checkoutType,
            body.guestId,
            body.productName,
            body.amount,
        );
    }

    @Post('/capture/:paymentIntentId')
    async captureHold(
        @Headers(TAB_ID_HEADER) tabId: string,
        @Param('paymentIntentId') paymentIntentId: string,
        @Body() body: { amountToCapture?: number },
    ) {
        return this.stripePaymentService.captureHold(paymentIntentId, tabId, body.amountToCapture);
    }

    @Post('/release/:paymentIntentId')
    async releaseHold(
        @Headers(TAB_ID_HEADER) tabId: string,
        @Param('paymentIntentId') paymentIntentId: string
    ) {
        return this.stripePaymentService.releaseHold(paymentIntentId, tabId);
    }

    @Post('/refund/:paymentIntentId')
    async refundPayment(
        @Headers(TAB_ID_HEADER) tabId: string,
        @Param('paymentIntentId') paymentIntentId: string,
        @Body() body: { amountToRefund?: number },
    ) {
        return this.stripePaymentService.refundPayment(paymentIntentId, tabId, body.amountToRefund);
    }

    // 1. Hotel clicks "Set up Payouts" OR gets redirected to refresh_url
    @Post('onboarding-link')
    async startOrResumeOnboarding(@Body() payload: any) {
        const result = await this.stripeConnectService.createOnboardingLink({
            clientId: payload.clientId,
            email: payload.email,
            businessName: payload.businessName,
            country: payload.country || 'MX',
            existingStripeAccountId: '',
        });

        // Ensure hotel.stripeAccountId is persisted in your DB if newly created
        return { url: result.onboardingUrl };
    }

    // 2. Hotel clicks "View Payouts / Bank Settings" after onboarding is complete
    @Get('dashboard-link')
    async getExpressDashboard(@Query('accountId') accountId: string) {
        const url = await this.stripeConnectService.createExpressDashboardLink(
            accountId,
        );
        return { url };
    }

    @Get('status')
    async getAccountStatus(@Query('clientId') clientId: string) {
        // Pass the logged-in user's ID (or organization/client ID) from your auth guard
        return this.stripeConnectService.syncAndGetAccountStatus(clientId);
    }

    @Get('draft-booking/:bookingId')
    async getDraftBooking(@Param('bookingId') bookingUuid: string) {
        return this.stripePaymentService.getDraftBooking(bookingUuid);
    }

    @Post('booking/payment')
    createIncidentalCharge(@Headers(TAB_ID_HEADER) tabId: string,
    @Body() payload: {
        bookingId: string;
        paymentMethodId: string;
        amount: number;
        description: string;
        isHold: boolean;
    }) {
        return this.stripePaymentService.createBookingPayment(
            payload.bookingId,
            payload.amount,
            payload.description,
            payload.paymentMethodId,
            payload.isHold,
            tabId
        );
    }

    @Delete('payment-method/:id')
    deletePaymentMethod(@Param('id') paymentMethodId: string) {
        return this.stripePaymentService.detachPaymentMethod(paymentMethodId);
    }

    @Post('booking/cancel')
    cancelBooking(@Headers(TAB_ID_HEADER) tabId: string, @Body() payload: {
        canceledByGuest: boolean;
        paymentIntentId: string;
        bookedRoomId?: string;
        cancelQuantity?: number;
    }) {
        return this.stripePaymentService.cancelBooking(
            payload.canceledByGuest,
            payload.paymentIntentId,
            payload.bookedRoomId,
            payload.cancelQuantity,
            tabId
        );
    }
}
