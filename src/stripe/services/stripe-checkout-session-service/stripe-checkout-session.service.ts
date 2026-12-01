import { Inject, Injectable } from '@nestjs/common';
import { Guest } from 'src/lodging/guests/entities/guest.entity';
import { GuestsService } from 'src/lodging/guests/guests.service';
import Stripe from 'stripe';

@Injectable()
export class StripeCheckoutSessionService {
    private readonly stripe: Stripe;
    private readonly APP_BASE_URL = process.env.FRONTEND_URL;
    @Inject(GuestsService)
    private guestService: GuestsService;

    constructor() {
        this.stripe = new Stripe(process.env.STRIPE_SECRET_KEY!, {
            apiVersion: process.env.STRIPE_API_VERSION as any, // Use your dashboard's pinned API version
        });
    }

    async createCheckoutSession(
        tabId: string,
        clientPageId: string,
        checkoutType: string,
        guestId?: string,
        productName?: string,
        amountInCentavos?: number,
    ) {
        let guest: Guest | null = null;
        if (guestId) {
            guest = await this.guestService.findOne(guestId);
        }

        const session = await this.stripe.checkout.sessions.create({
            mode: checkoutType === 'setup' ? 'setup' : 'payment',
            currency: checkoutType === 'setup' ? 'mxn' : undefined,
            customer: guest ? guest.stripeCustId : undefined,
            line_items: checkoutType === 'setup' ? [] : [
                {
                    price_data: {
                        currency: 'mxn',
                        product_data: {
                            name: productName as any,
                        },
                        // Stripe expects amounts in centavos (e.g., 15000 = $150.00 MXN)
                        unit_amount: amountInCentavos,
                    },
                    quantity: 1,
                },
            ],
            payment_intent_data: checkoutType === 'setup' ? undefined : {
                capture_method: checkoutType === 'hold' ? 'manual' : 'automatic_async',
                metadata: {
                    productName: productName as any,
                },
            },
            success_url: `${this.APP_BASE_URL}/checkout/{CHECKOUT_SESSION_ID}/success?type=${checkoutType}`,
            cancel_url: `${this.APP_BASE_URL}/checkout/cancel?type=${checkoutType}`,
            metadata: {
                userId: 'temp-user',
                tabId,
                clientPageId,
                checkoutType
            }
        });

        return {
            sessionId: session.id,
            checkoutUrl: session.url,
        };
    }
}
