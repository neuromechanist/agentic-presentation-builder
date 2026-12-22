/**
 * Curated shipped example decks for the hosted viewer gallery.
 *
 * Every entry points to a deck under ./examples/ whose schema validation passes
 * and whose local image, background, and branding assets exist on disk.
 * (comprehensive-demo.json is intentionally omitted because it references a
 * missing ./assets/example-image.png file.)
 */

export const EXAMPLE_DECK_GALLERY = [
  {
    id: 'hello-world',
    title: 'Hello World',
    description: 'A quick three-slide introduction to the presentation engine.',
    path: './examples/hello-world.json',
    tags: ['starter', 'default'],
  },
  {
    id: 'advanced-features-demo',
    title: 'Advanced Features Demo',
    description: 'Code blocks, tables, and interactive presentation controls.',
    path: './examples/advanced-features-demo.json',
    tags: ['code', 'tables'],
  },
  {
    id: 'image-demo',
    title: 'Image Positioning Demo',
    description: 'Image placement, captions, and sizing across slide layouts.',
    path: './examples/image-demo.json',
    tags: ['images', 'layout'],
  },
  {
    id: 'markdown-math-demo',
    title: 'Markdown and Math Demo',
    description: 'GitHub-style alerts, fenced code, inline code, and LaTeX math.',
    path: './examples/markdown-math-demo.json',
    tags: ['markdown', 'math'],
  },
  {
    id: 'callout-demo',
    title: 'Callout Boxes Demo',
    description: 'Styled tip, warning, important, note, and info callout blocks.',
    path: './examples/callout-demo.json',
    tags: ['callouts', 'components'],
  },
  {
    id: 'animation-demo',
    title: 'Animation System Demo',
    description: 'Fragment animations, reveal ordering, and slide transitions.',
    path: './examples/animation-demo.json',
    tags: ['animations', 'fragments'],
  },
  {
    id: 'theme-showcase-dark',
    title: 'Theme Showcase: Dark',
    description: 'High-contrast dark theme styling across core slide elements.',
    path: './examples/theme-showcase-dark.json',
    tags: ['theme', 'dark'],
  },
  {
    id: 'theme-showcase-academic',
    title: 'Theme Showcase: Academic',
    description: 'Clean academic theme suited for research talks and lectures.',
    path: './examples/theme-showcase-academic.json',
    tags: ['theme', 'academic'],
  },
];
