import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createImportedDeckFileCatalog,
  rewriteImportedPresentationAssetPaths
} from '../src/utils/local-deck.js';

test('createImportedDeckFileCatalog strips the selected root folder prefix', () => {
  const files = [
    { name: 'demo.json', webkitRelativePath: 'deck/demo.json' },
    { name: 'chart.png', webkitRelativePath: 'deck/images/chart.png' },
    { name: 'logo.png', webkitRelativePath: 'deck/shared/logo.png' }
  ];

  const catalog = createImportedDeckFileCatalog(files);

  assert.deepEqual(catalog.jsonFiles, ['demo.json']);
  assert.ok(catalog.filesByPath.has('images/chart.png'));
  assert.ok(catalog.filesByPath.has('shared/logo.png'));
});

test('rewriteImportedPresentationAssetPaths resolves relative and root-relative asset paths', () => {
  const presentation = {
    presentation: {
      metadata: {
        title: 'Local Deck',
        theme: 'default'
      },
      slides: [
        {
          background: './images/background.png',
          elements: [
            {
              type: 'image',
              src: '../shared/logo.png'
            },
            {
              type: 'image',
              src: '/shared/logo.png'
            },
            {
              type: 'image',
              src: 'https://example.com/remote.png'
            }
          ]
        }
      ]
    }
  };

  const filesByPath = new Map([
    ['decks/demo.json', { name: 'demo.json' }],
    ['decks/images/background.png', { name: 'background.png' }],
    ['shared/logo.png', { name: 'logo.png' }]
  ]);

  const seenFiles = [];
  const result = rewriteImportedPresentationAssetPaths(presentation, {
    createObjectUrl(file) {
      seenFiles.push(file.name);
      return `blob:${file.name}`;
    },
    filesByPath,
    jsonRelativePath: 'decks/demo.json'
  });

  assert.equal(result.presentationData.presentation.slides[0].background, 'blob:background.png');
  assert.equal(result.presentationData.presentation.slides[0].elements[0].src, 'blob:logo.png');
  assert.equal(result.presentationData.presentation.slides[0].elements[1].src, 'blob:logo.png');
  assert.equal(
    result.presentationData.presentation.slides[0].elements[2].src,
    'https://example.com/remote.png'
  );
  assert.deepEqual(seenFiles, ['background.png', 'logo.png']);
  assert.equal(result.objectUrls.length, 2);
  assert.equal(result.unresolvedAssets.length, 0);
});

test('rewriteImportedPresentationAssetPaths reports unresolved relative assets', () => {
  const presentation = {
    presentation: {
      metadata: {
        title: 'Missing Assets',
        theme: 'default'
      },
      slides: [
        {
          elements: [
            {
              type: 'image',
              src: './images/missing.png'
            }
          ]
        }
      ]
    }
  };

  const result = rewriteImportedPresentationAssetPaths(presentation, {
    createObjectUrl() {
      assert.fail('createObjectUrl should not be called for missing assets');
    },
    filesByPath: new Map([['demo.json', { name: 'demo.json' }]]),
    jsonRelativePath: 'demo.json'
  });

  assert.equal(result.presentationData.presentation.slides[0].elements[0].src, './images/missing.png');
  assert.deepEqual(result.unresolvedAssets, [
    {
      assetPath: './images/missing.png',
      resolvedPath: 'images/missing.png'
    }
  ]);
});

test('createImportedDeckFileCatalog auto mode preserves flat archive paths', () => {
  const files = [
    { name: 'presentation.json', relativePath: 'presentation.json' },
    { name: 'chart.png', relativePath: 'assets/chart.png' }
  ];

  const catalog = createImportedDeckFileCatalog(files);

  assert.deepEqual(catalog.jsonFiles, ['presentation.json']);
  assert.ok(catalog.filesByPath.has('presentation.json'));
  assert.ok(catalog.filesByPath.has('assets/chart.png'));
  assert.equal(catalog.filesByPath.has('chart.png'), false);
});

test('createImportedDeckFileCatalog auto mode strips a single wrapper folder', () => {
  const files = [
    { name: 'presentation.json', relativePath: 'my-talk/presentation.json' },
    { name: 'chart.png', relativePath: 'my-talk/assets/chart.png' }
  ];

  const catalog = createImportedDeckFileCatalog(files);

  assert.deepEqual(catalog.jsonFiles, ['presentation.json']);
  assert.ok(catalog.filesByPath.has('assets/chart.png'));
  assert.equal(catalog.filesByPath.has('my-talk/assets/chart.png'), false);
});

test('createImportedDeckFileCatalog auto mode keeps sibling top-level folders intact', () => {
  const files = [
    { name: 'demo.json', relativePath: 'deck-a/demo.json' },
    { name: 'chart.png', relativePath: 'deck-b/chart.png' }
  ];

  const catalog = createImportedDeckFileCatalog(files);

  assert.deepEqual(catalog.jsonFiles, ['deck-a/demo.json']);
  assert.ok(catalog.filesByPath.has('deck-b/chart.png'));
});

test('createImportedDeckFileCatalog honors explicit stripRootFolder false and true', () => {
  const wrapperFiles = [
    { name: 'demo.json', webkitRelativePath: 'deck/demo.json' },
    { name: 'chart.png', webkitRelativePath: 'deck/images/chart.png' }
  ];

  const kept = createImportedDeckFileCatalog(wrapperFiles, { stripRootFolder: false });
  assert.deepEqual(kept.jsonFiles, ['deck/demo.json']);
  assert.ok(kept.filesByPath.has('deck/images/chart.png'));

  const mixedFiles = [
    { name: 'root.json', relativePath: 'root.json' },
    { name: 'chart.png', relativePath: 'assets/chart.png' }
  ];
  const forcedStrip = createImportedDeckFileCatalog(mixedFiles, { stripRootFolder: true });
  assert.ok(forcedStrip.filesByPath.has('root.json'));
  assert.ok(forcedStrip.filesByPath.has('chart.png'));
  assert.equal(forcedStrip.filesByPath.has('assets/chart.png'), false);
});

test('rewriteImportedPresentationAssetPaths resolves branding logo asset', () => {
  const presentation = {
    presentation: {
      metadata: {
        title: 'Branded Deck',
        theme: 'default',
        branding: {
          logo: {
            src: './assets/logo.png',
            alt: 'Lab logo'
          }
        }
      },
      slides: []
    }
  };

  const result = rewriteImportedPresentationAssetPaths(presentation, {
    createObjectUrl(file) {
      return `blob:${file.name}`;
    },
    filesByPath: new Map([['assets/logo.png', { name: 'logo.png' }]]),
    jsonRelativePath: 'presentation.json'
  });

  assert.equal(
    result.presentationData.presentation.metadata.branding.logo.src,
    'blob:logo.png'
  );
  assert.equal(result.unresolvedAssets.length, 0);
});

test('rewriteImportedPresentationAssetPaths skips CSS backgrounds and flags root-escaping relative paths', () => {
  const presentation = {
    presentation: {
      metadata: {
        title: 'Edge Cases',
        theme: 'default'
      },
      slides: [
        {
          background: 'linear-gradient(to right, #000, #fff)',
          elements: [
            {
              type: 'image',
              src: '../outside.png'
            }
          ]
        },
        {
          background: 'rebeccapurple',
          elements: []
        }
      ]
    }
  };

  const result = rewriteImportedPresentationAssetPaths(presentation, {
    createObjectUrl() {
      assert.fail('createObjectUrl should not be called');
    },
    filesByPath: new Map([
      ['presentation.json', { name: 'presentation.json' }],
      ['outside.png', { name: 'outside.png' }]
    ]),
    jsonRelativePath: 'presentation.json'
  });

  assert.equal(
    result.presentationData.presentation.slides[0].background,
    'linear-gradient(to right, #000, #fff)'
  );
  assert.equal(result.presentationData.presentation.slides[1].background, 'rebeccapurple');
  assert.equal(result.presentationData.presentation.slides[0].elements[0].src, '../outside.png');
  assert.deepEqual(result.unresolvedAssets, [
    {
      assetPath: '../outside.png',
      resolvedPath: null
    }
  ]);
});
