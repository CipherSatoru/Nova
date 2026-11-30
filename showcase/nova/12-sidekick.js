// The chosen sidekick: the LED matrix dither blob, without the drips, with the agent layer on top.
Nova.register(Nova.ditherKit({
  id: 'sidekick', label: 'Sidekick', matrix: true, pixel: 1.3, glow: 0.55, speed: 80,
  pal: [[4, 16, 18], [14, 92, 96], [40, 196, 184], [120, 255, 226], [230, 255, 250]],
  plugin: (kit) => Nova.agentPlugin?.(kit) ?? null,
}));
