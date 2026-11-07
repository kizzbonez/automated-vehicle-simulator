// Recharts wrappers that apply the data-viz spec once: 2px lines, bars <= 24px
// with 4px rounded data-ends, solid hairline grid, muted axes, hover tooltip.

import type { ReactNode } from 'react';
import { Bar, BarChart, CartesianGrid, Legend, Line, LineChart, ReferenceLine, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { CHART, SERIES } from '../lib/format';

export const axisProps = {
  stroke: CHART.axis,
  tick: { fill: CHART.muted, fontSize: 11 },
  tickLine: false,
  axisLine: { stroke: CHART.axis },
};

export function ChartTooltip(props: { formatter?: (v: any, name: string) => [ReactNode, string] | ReactNode; labelFormatter?: (l: any) => ReactNode }) {
  return (
    <Tooltip
      formatter={props.formatter as any}
      labelFormatter={props.labelFormatter}
      contentStyle={{ borderRadius: 10, border: '1px solid #e2e8f0', boxShadow: '0 8px 24px -8px rgba(15,23,42,0.25)', fontSize: 12, padding: '8px 10px' }}
      labelStyle={{ color: '#0f172a', fontWeight: 600, marginBottom: 4 }}
      itemStyle={{ color: '#334155', padding: 0 }}
      cursor={{ stroke: CHART.axis, strokeWidth: 1, fill: 'rgba(148,163,184,0.12)' }}
    />
  );
}

export function legendProps() {
  return { iconType: 'circle' as const, iconSize: 8, wrapperStyle: { fontSize: 12, color: CHART.text, paddingTop: 4 } };
}

const tFmt = (t: number) => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });

/** Single-series live line chart over time (no legend: the title names the series). */
export function TimeLine({ data, dataKey, color = SERIES[0], height = 150, unit = '', domain, refLine, refLabel, digits = 1 }: { data: any[]; dataKey: string; color?: string; height?: number; unit?: string; domain?: [number | string, number | string]; refLine?: number; refLabel?: string; digits?: number }) {
  return (
    <ResponsiveContainer width="100%" height={height}>
      <LineChart data={data} margin={{ top: 8, right: 12, bottom: 0, left: -12 }}>
        <CartesianGrid stroke={CHART.grid} vertical={false} />
        <XAxis dataKey="t" type="number" domain={['dataMin', 'dataMax']} tickFormatter={tFmt} {...axisProps} minTickGap={50} />
        <YAxis domain={domain ?? ['auto', 'auto']} {...axisProps} width={44} />
        <ChartTooltip labelFormatter={tFmt} formatter={(v: any) => [`${typeof v === 'number' ? v.toFixed(digits) : v}${unit}`, dataKey]} />
        {refLine !== undefined && <ReferenceLine y={refLine} stroke={CHART.muted} strokeWidth={1} label={{ value: refLabel, position: 'insideTopRight', fill: CHART.muted, fontSize: 10 }} />}
        <Line type="monotone" dataKey={dataKey} stroke={color} strokeWidth={2} dot={false} isAnimationActive={false} connectNulls />
      </LineChart>
    </ResponsiveContainer>
  );
}

export function SimpleBars({ data, xKey, bars, height = 220, stacked = false, unit = '', layout = 'horizontal', yDomain }: { data: any[]; xKey: string; bars: { key: string; label: string; color: string }[]; height?: number; stacked?: boolean; unit?: string; layout?: 'horizontal' | 'vertical'; yDomain?: [number, number] }) {
  const vertical = layout === 'vertical';
  return (
    <ResponsiveContainer width="100%" height={height}>
      <BarChart data={data} layout={vertical ? 'vertical' : 'horizontal'} margin={{ top: 8, right: 16, bottom: 0, left: vertical ? 8 : -12 }} barGap={2} barCategoryGap="22%">
        <CartesianGrid stroke={CHART.grid} vertical={vertical} horizontal={!vertical} />
        {vertical ? (
          <>
            <XAxis type="number" {...axisProps} domain={yDomain} />
            <YAxis type="category" dataKey={xKey} {...axisProps} width={120} />
          </>
        ) : (
          <>
            <XAxis dataKey={xKey} {...axisProps} interval={0} />
            <YAxis {...axisProps} width={44} domain={yDomain} />
          </>
        )}
        <ChartTooltip formatter={(v: any, name: string) => [`${typeof v === 'number' ? (Number.isInteger(v) ? v : v.toFixed(1)) : v}${unit}`, name]} />
        {bars.length > 1 && <Legend {...legendProps()} />}
        {bars.map((b, i) => (
          <Bar key={b.key} dataKey={b.key} name={b.label} fill={b.color} maxBarSize={24} stackId={stacked ? 's' : undefined} radius={stacked ? (i === bars.length - 1 ? (vertical ? [0, 4, 4, 0] : [4, 4, 0, 0]) : 0) : vertical ? [0, 4, 4, 0] : [4, 4, 0, 0]} isAnimationActive={false} stroke="#fff" strokeWidth={stacked ? 1 : 0} />
        ))}
      </BarChart>
    </ResponsiveContainer>
  );
}

export { SERIES };
