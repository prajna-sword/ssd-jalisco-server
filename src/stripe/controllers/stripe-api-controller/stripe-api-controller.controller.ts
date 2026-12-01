import { Body, Controller, Get, Headers, Inject, Param, Post, Query } from '@nestjs/common';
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

    // For manual capture feature
    @Post('/create-payment-qr')
    async createQrSession(
        @Body() body: { amount: number; productName: string; clientPageId: string; },
        @Headers(TAB_ID_HEADER) tabId: string) {
        return this.stripeCheckoutSessionService.createMexicoCheckoutSession(
            body.amount,
            body.productName,
            tabId,
            body.clientPageId
        );
    }

    @Post('/create-hold-qr')
    async createHoldSession(
        @Body() body: { amount: number; productName: string; clientPageId: string; },
        @Headers(TAB_ID_HEADER) tabId: string) {
        return this.stripeCheckoutSessionService.createHotelHoldSession(
            body.amount,
            body.productName,
            tabId,
            body.clientPageId
        );
    }

    @Post('/capture/:paymentIntentId')
    async captureHold(
        @Param('paymentIntentId') paymentIntentId: string,
        @Body() body: { amountToCapture?: number },
    ) {
        return this.stripePaymentService.captureHold(paymentIntentId, body.amountToCapture);
    }

    @Post('/release/:paymentIntentId')
    async releaseHold(@Param('paymentIntentId') paymentIntentId: string) {
        return this.stripePaymentService.releaseHold(paymentIntentId);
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

    // TEST ONLY
    @Get('capture/:intentId')
    capturePayment(@Param('intentId') intentId: string) {
        return this.stripePaymentService.captureHold(intentId);
    }

    @Post('booking/payment')
    createIncidentalCharge(@Body() payload: {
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
            payload.isHold
        );
    }
}
