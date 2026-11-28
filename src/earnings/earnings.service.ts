import { Inject, Injectable } from '@nestjs/common';
import { ChartValue, EarningsResponse, EarningsSummary, MONTH_NAMES } from 'src/earnings/dto/earnings.dto';
import { Payment } from 'src/payments/entities/payment.entity';
import { PaymentsService } from 'src/payments/payments.service';

@Injectable()
export class EarningsService {
    @Inject(PaymentsService)
    private paymentsService: PaymentsService;

    async getClientPageEarnings(clientPageId: string): Promise<EarningsResponse> {
        const payments = await this.paymentsService.getClientPagePayments(clientPageId);
        return {
            summary: this.summarizePayments(payments),
            chartValues: this.buildChartValues(payments)
        }
    }

    summarizePayments(
        payments: Payment[],
        referenceDate: Date = new Date()
    ): EarningsSummary {
        const nowTime = referenceDate.getTime();

        // Start of Today (00:00:00.000 local time)
        const startOfToday = new Date(
            referenceDate.getFullYear(),
            referenceDate.getMonth(),
            referenceDate.getDate()
        ).getTime();

        // Start of This Week (Sunday = 0; use `(day + 6) % 7` for Monday start)
        const startOfWeekDate = new Date(referenceDate);
        startOfWeekDate.setDate(referenceDate.getDate() - referenceDate.getDay());
        startOfWeekDate.setHours(0, 0, 0, 0);
        const startOfWeek = startOfWeekDate.getTime();

        // Start of This Month (1st of current month at 00:00:00.000)
        const startOfMonth = new Date(
            referenceDate.getFullYear(),
            referenceDate.getMonth(),
            1
        ).getTime();

        // Year to Date (Jan 1st of current year at 00:00:00.000)
        const startOfYear = new Date(referenceDate.getFullYear(), 0, 1).getTime();

        // Last 3 Months (Rolling 3-month window from start of day 3 months ago)
        const threeMonthsAgoDate = new Date(
            referenceDate.getFullYear(),
            referenceDate.getMonth() - 3,
            referenceDate.getDate()
        );
        const startOfLastThreeMonths = threeMonthsAgoDate.getTime();

        return payments.reduce<EarningsSummary>(
            (acc, payment) => {
                const txTime = new Date(payment.transactionTimestamp).getTime();

                // Skip invalid dates or future-dated payments if needed
                if (Number.isNaN(txTime) || txTime > nowTime) {
                    return acc;
                }

                acc.allTime += this.moneyToNumber(payment.netClientAmount);

                if (txTime >= startOfToday) acc.today += this.moneyToNumber(payment.netClientAmount);
                if (txTime >= startOfWeek) acc.week += this.moneyToNumber(payment.netClientAmount);
                if (txTime >= startOfMonth) acc.month += this.moneyToNumber(payment.netClientAmount);
                if (txTime >= startOfYear) acc.ytd += this.moneyToNumber(payment.netClientAmount);
                if (txTime >= startOfLastThreeMonths) acc.threeMonths += this.moneyToNumber(payment.netClientAmount);

                return acc;
            },
            {
                today: 0,
                week: 0,
                month: 0,
                ytd: 0,
                threeMonths: 0,
                allTime: 0,
            }
        );
    }

    buildChartValues(
        payments: Payment[],
        referenceDate: Date = new Date()
    ): Record<string, ChartValue> {
        const currentYear = referenceDate.getFullYear();
        const currentMonth = referenceDate.getMonth(); // 0-indexed (10 = Nov)
        const nowTime = referenceDate.getTime();

        // 1. Setup YTD buckets (Jan up to currentMonth)
        const ytdLabels = MONTH_NAMES.slice(0, currentMonth + 1);
        const ytdValues = new Array(ytdLabels.length).fill(0);

        // 2. Setup 3-Months buckets (currentMonth - 3 through currentMonth = 4 labels)
        // Change `i = 3` to `i = 2` if you only want 3 total bars (e.g., Sep, Oct, Nov)
        const threeMonthsLabels: string[] = [];
        const threeMonthsKeys = new Map<string, number>(); // "YYYY-M" -> array index

        for (let i = 2; i >= 0; i--) {
            const d = new Date(currentYear, currentMonth - i, 1);
            const key = `${d.getFullYear()}-${d.getMonth()}`;
            threeMonthsKeys.set(key, threeMonthsLabels.length);
            threeMonthsLabels.push(MONTH_NAMES[d.getMonth()]);
        }
        const threeMonthsValues = new Array(threeMonthsLabels.length).fill(0);

        // 3. Setup All-Time yearly buckets (defaulting to a 5-year window ending currentYear)
        const startYear = currentYear - 4;
        const allTimeYears: number[] = [];
        for (let y = startYear; y <= currentYear; y++) {
            allTimeYears.push(y);
        }
        const allTimeLabels = allTimeYears.map(String);
        const allTimeValues = new Array(allTimeLabels.length).fill(0);

        // Single O(n) pass over all payments
        payments.reduce((_, payment) => {
            const txDate = new Date(payment.transactionTimestamp);
            const txTime = txDate.getTime();

            if (Number.isNaN(txTime) || txTime > nowTime) {
                return null;
            }

            const txYear = txDate.getFullYear();
            const txMonth = txDate.getMonth();

            // Populate YTD
            if (txYear === currentYear && txMonth <= currentMonth) {
                ytdValues[txMonth] += this.moneyToNumber(payment.netClientAmount);
            }

            // Populate Three Months
            const monthKey = `${txYear}-${txMonth}`;
            const threeMonthIdx = threeMonthsKeys.get(monthKey);
            if (threeMonthIdx !== undefined) {
                threeMonthsValues[threeMonthIdx] += this.moneyToNumber(payment.netClientAmount);
            }

            // Populate All-Time (expands dynamically if a payment is older than startYear)
            if (txYear < allTimeYears[0]) {
                const diff = allTimeYears[0] - txYear;
                for (let step = 1; step <= diff; step++) {
                    const missingYear = allTimeYears[0] - 1;
                    allTimeYears.unshift(missingYear);
                    allTimeLabels.unshift(String(missingYear));
                    allTimeValues.unshift(0);
                }
            }
            const yearIdx = txYear - allTimeYears[0];
            if (yearIdx >= 0 && yearIdx < allTimeValues.length) {
                allTimeValues[yearIdx] += this.moneyToNumber(payment.netClientAmount);
            }

            return null;
        }, null);

        // Round to 2 decimal places to avoid floating-point drift
        const round = (nums: number[]) => nums.map((n) => Math.round(n * 100) / 100);

        return {
            ytd: { labels: ytdLabels, values: round(ytdValues) },
            threeMonths: { labels: threeMonthsLabels, values: round(threeMonthsValues) },
            allTime: { labels: allTimeLabels, values: round(allTimeValues) },
        };
    }

    moneyToNumber(moneyStr: string): number {
        if (!moneyStr) {
            return 0;
        }
        // Removes everything except digits, hyphens, and decimal points
        const cleanString = moneyStr.replace(/[^0-9.-]+/g, "");
        return parseFloat(cleanString);
    }
}
