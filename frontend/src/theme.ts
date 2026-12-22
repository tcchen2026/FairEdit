export const themes = ['Graphite', 'Black', 'Mist'] as const
export type Theme = (typeof themes)[number]
