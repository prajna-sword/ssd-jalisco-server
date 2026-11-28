export type EarningsPeriod =
    | 'today'
    | 'week'
    | 'month'
    | 'ytd'
    | 'threeMonths'
    | 'allTime';

export interface EarningsSummary {
    today: number;
    week: number;
    month: number;
    ytd: number;
    threeMonths: number;
    allTime: number;
}

export interface ChartValue {
    labels: string[],
    values: number[]
}

export interface EarningsResponse {
    chartValues: Record<string, ChartValue>,
    summary: EarningsSummary
}

export const MONTH_NAMES = [
  'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun',
  'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'
];