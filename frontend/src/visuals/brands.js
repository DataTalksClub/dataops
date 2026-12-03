// Default brand definitions, ported from Valeria's carousel renderer (bots-management
// tools/carousel-renderer/brands/*/brand.json). Editable brands stored in DynamoDB come later.
//
// author.image names an asset that resolveAsset() turns into a URL or data: URI. The alexey
// avatar is a photo and stays out of this public repository: it will come from S3
// (promotion-media/brands/), and tests use a placeholder. The DTC logo is drawn inline
// (imageMode "mask") and tinted per theme, so it ships here as markup.

const DTC_LOGO_SVG =
  '<svg viewBox="0 0 184 192" fill="none" xmlns="http://www.w3.org/2000/svg"><path d="M146.426 188.458C109.288 199.693 43.5308 183.946 16.7604 ' +
  '144.848C-22.5666 87.2886 10.735 8.6418 81.0092 0.656122C121.993 -4.00219 159.001 16.3336 176.135 55.6225C192.616 93.4161 182.239 134.096 149' +
  '.601 161.476C144.072 166.117 137.393 169.418 130.826 173.575C132.335 177.732 140.357 181.241 146.522 183.385C147.067 183.561 147.54 183.906 ' +
  '147.873 184.369C148.205 184.832 148.378 185.388 148.367 185.956C148.357 186.524 148.162 187.074 147.813 187.524C147.464 187.974 146.978 188.' +
  '302 146.426 188.458ZM69.5337 84.8687C68.3202 81.8838 66.3824 79.2417 63.8919 77.1769C61.3126 75.1102 58.3194 73.6107 55.1109 72.7778C51.3956' +
  ' 71.8057 47.565 71.3348 43.7226 71.3777C41.7461 71.3777 39.383 71.4584 36.6333 71.6197C33.9708 71.7872 31.321 72.1134 28.6981 72.5963V119.78' +
  '4C31.2577 120.304 33.851 120.645 36.4589 120.804C39.0923 120.931 41.3973 120.994 43.3738 120.994C47.3319 121.045 51.2765 120.527 55.0847 119' +
  '.456C58.3319 118.557 61.349 116.984 63.9355 114.841C66.4043 112.729 68.3269 110.062 69.5424 107.063C70.9305 103.57 71.6033 99.8393 71.5219 9' +
  '6.0867C71.6103 92.2541 70.9347 88.442 69.5337 84.8687V84.8687ZM39.7027 80.8845C40.4521 80.7889 41.2059 80.7312 41.9612 80.7117C42.7547 80.71' +
  '17 43.5308 80.7117 44.2807 80.7117C49.7859 80.7117 53.8087 82.0167 56.3491 84.6267C58.8895 87.2367 60.1568 91.0798 60.151 96.1558C60.151 101' +
  '.001 58.8227 104.801 56.166 107.555C53.5093 110.309 49.44 111.684 43.958 111.678C43.0163 111.678 42.2141 111.678 41.5252 111.678C40.8363 111' +
  '.678 40.2433 111.617 39.7289 111.574L39.7027 80.8845ZM72.4288 71.9395V81.2388H87.1742V120.389H98.1701V81.2388H112.916V71.9395H72.4288ZM148.0' +
  '13 120.242C150.305 119.706 152.512 118.86 154.571 117.728L151.536 108.99L149.487 109.854C148.64 110.213 147.766 110.502 146.871 110.718C145.' +
  '756 111 144.627 111.222 143.488 111.384C142.061 111.582 140.621 111.674 139.18 111.66C136.954 111.721 134.742 111.305 132.692 110.442C130.98' +
  '9 109.699 129.493 108.557 128.333 107.115C127.183 105.638 126.365 103.935 125.935 102.119C125.425 100.072 125.176 97.9701 125.193 95.862C125' +
  '.133 93.4376 125.514 91.0223 126.318 88.7319C126.964 86.9433 127.987 85.3112 129.318 83.9439C130.523 82.732 131.994 81.8122 133.617 81.2561C' +
  '135.215 80.6914 136.899 80.3992 138.596 80.3919C140.892 80.3681 143.181 80.6589 145.397 81.2561C147.209 81.7428 148.964 82.4208 150.629 83.2' +
  '785L153.804 74.4718C153.429 74.2384 152.818 73.91 151.972 73.4952C150.975 73.0265 149.943 72.6336 148.885 72.3198C147.427 71.8796 145.941 71' +
  '.5303 144.438 71.274C142.575 70.9559 140.687 70.8027 138.796 70.816C135.4 70.7843 132.025 71.352 128.83 72.4926C125.888 73.5637 123.212 75.2' +
  '464 120.982 77.4275C118.697 79.6939 116.915 82.4079 115.75 85.3959C114.426 88.8169 113.778 92.4579 113.84 96.1212C113.84 104.188 115.921 110' +
  '.41 120.083 114.789C124.246 119.168 130.3 121.357 138.247 121.357C141.537 121.402 144.82 121.027 148.013 120.242Z" fill="currentColor"/></sv' +
  'g>';

export const BRANDS = {
  alexey: {
    name: 'alexey',
    author: {
      name: 'Alexey Grigorev',
      meta: 'Practical AI engineering',
      image: 'brands/alexey/avatar.jpg',
      imageShape: 'circle',
      handle: '@Al_Grigor',
    },
    fonts: {
      head: {
        family: 'Inter Variable',
        file: 'fonts/inter-latin-wght-normal.woff2',
        weight: 800,
        tracking: '-0.035em',
      },
      body: {
        family: 'Inter Variable',
        file: 'fonts/inter-latin-wght-normal.woff2',
        weight: 400,
      },
      mono: {
        family: 'JetBrains Mono',
        file: 'fonts/jetbrains-mono-latin-500-normal.woff2',
        weight: 500,
      },
      sub: {
        family: 'Inter Variable',
        file: 'fonts/inter-latin-wght-normal.woff2',
        weight: 700,
      },
    },
    kickerStyle: 'mono',
    themes: {
      dark: {
        bg: '#0A0A0A',
        ink: '#FFFFFF',
        soft: '#D9D9D9',
        muted: '#9A9A9A',
        accent: '#ADF64E',
        accentInk: '#0A0A0A',
        markBg: 'transparent',
        markInk: '#ADF64E',
        kicker: '#ADF64E',
        rule: '#2A2A2A',
        card: '#171717',
        cardStrong: '#1F2A12',
        codeBg: '#171717',
        codeInk: '#EDEDED',
      },
      light: {
        bg: '#F5F5F2',
        ink: '#0A0A0A',
        soft: '#262626',
        muted: '#5C5C5C',
        accent: '#0A0A0A',
        accentInk: '#ADF64E',
        markBg: '#ADF64E',
        markInk: '#0A0A0A',
        kicker: '#4A7A10',
        rule: '#DDDDD6',
        card: '#EAEAE4',
        cardStrong: '#E2F8C2',
        codeBg: '#0A0A0A',
        codeInk: '#EDEDED',
      },
      accent: {
        bg: '#ADF64E',
        ink: '#0A0A0A',
        soft: '#1A1A1A',
        muted: '#36471F',
        accent: '#0A0A0A',
        accentInk: '#ADF64E',
        markBg: '#0A0A0A',
        markInk: '#ADF64E',
        kicker: '#0A0A0A',
        rule: '#94D93C',
        card: '#9DE443',
        cardStrong: '#0A0A0A',
        codeBg: '#0A0A0A',
        codeInk: '#EDEDED',
      },
    },
    defaultTheme: {
      cover: 'dark',
      statement: 'dark',
      'title-paragraph': 'light',
      stat: 'accent',
      'stats-row': 'light',
      steps: 'light',
      compare: 'light',
      diagram: 'dark',
      code: 'light',
      quote: 'dark',
      image: 'light',
      person: 'light',
      outro: 'dark',
      'x-resource': 'light',
      timeline: 'light',
      table: 'light',
      checklist: 'light',
      grid: 'light',
      event: 'light',
    },
    outro: {
      action: 'Follow for more practical AI engineering notes',
    },
    minFont: {
      body: 34,
      meta: 22,
      resource: 36,
    },
    budgets: {
      cover: 28,
      statement: 26,
      'title-paragraph': 50,
      stat: 24,
      'stats-row': 34,
      steps: 60,
      compare: 50,
      diagram: 34,
      code: 50,
      quote: 46,
      image: 26,
      person: 40,
      outro: 40,
      'x-resource': 90,
      timeline: 50,
      table: 55,
      checklist: 40,
      grid: 50,
      event: 50,
    },
    resourceBand: 'dark',
    resource: {
      footer: 'Save it for later',
      maxSections: 4,
    },
    style: {
      borderWidth: '3px',
    },
  },
  dtc: {
    name: 'dtc',
    author: {
      name: 'DataTalks.Club',
      meta: 'datatalks.club',
      image: 'brands/dtc/logo.svg',
      imageShape: 'rounded',
      imageMode: 'mask',
      handle: '@DataTalksClub',
    },
    fonts: {
      head: {
        family: 'Ubuntu',
        file: 'fonts/ubuntu-latin-700-normal.woff2',
        weight: 700,
        tracking: '-0.02em',
      },
      body: {
        family: 'Ubuntu',
        file: 'fonts/ubuntu-latin-400-normal.woff2',
        weight: 400,
      },
      mono: {
        family: 'Ubuntu Mono',
        file: 'fonts/ubuntu-mono-latin-400-normal.woff2',
        weight: 400,
      },
      sub: {
        family: 'Ubuntu',
        file: 'fonts/ubuntu-latin-500-normal.woff2',
        weight: 500,
      },
    },
    kickerStyle: 'caps',
    themes: {
      light: {
        bg: '#F5F5F5',
        ink: '#161616',
        soft: '#2A2A2A',
        muted: '#5E5E5E',
        accent: '#2056A2',
        accentInk: '#FFFFFF',
        markBg: 'transparent',
        markInk: '#2056A2',
        kicker: '#2056A2',
        rule: '#DEDEDE',
        card: '#FFFFFF',
        cardStrong: '#E8EEF7',
        codeBg: '#161616',
        codeInk: '#F5F5F5',
        logo: '#2056A2',
        nodeBorder: '#D6DCE8',
        nodeBg: '#FFFFFF',
      },
      dark: {
        bg: '#161616',
        ink: '#F5F5F5',
        soft: '#DADADA',
        muted: '#A3A3A3',
        accent: '#2056A2',
        accentInk: '#FFFFFF',
        markBg: 'transparent',
        markInk: '#8DB4EA',
        kicker: '#8DB4EA',
        rule: '#2E2E2E',
        card: '#202020',
        cardStrong: '#1B2F4D',
        codeBg: '#0D0D0D',
        codeInk: '#F5F5F5',
        logo: '#F5F5F5',
        prog: '#8DB4EA',
        nodeBorder: '#333333',
        nodeBg: '#1F1F1F',
      },
      accent: {
        bg: '#2056A2',
        ink: '#FFFFFF',
        soft: '#E6ECF6',
        muted: '#C9D6EC',
        accent: '#FFFFFF',
        accentInk: '#2056A2',
        markBg: 'transparent',
        markInk: '#A9CBF7',
        kicker: '#C9DCF7',
        rule: '#3A6DB4',
        card: '#2A63B2',
        cardStrong: '#16437F',
        codeBg: '#161616',
        codeInk: '#F5F5F5',
        logo: '#FFFFFF',
        nodeBorder: '#4C7BC0',
        nodeBg: '#2A62B0',
      },
    },
    defaultTheme: {
      cover: 'accent',
      statement: 'dark',
      'title-paragraph': 'light',
      stat: 'dark',
      'stats-row': 'light',
      steps: 'light',
      compare: 'light',
      diagram: 'light',
      code: 'light',
      quote: 'dark',
      image: 'light',
      person: 'light',
      outro: 'accent',
      'x-resource': 'light',
      timeline: 'light',
      table: 'light',
      checklist: 'light',
      grid: 'light',
      event: 'light',
    },
    outro: {
      action: 'Follow for free courses, workshops and events',
    },
    minFont: {
      body: 34,
      meta: 22,
      resource: 36,
    },
    budgets: {
      cover: 28,
      statement: 26,
      'title-paragraph': 50,
      stat: 24,
      'stats-row': 34,
      steps: 60,
      compare: 50,
      diagram: 34,
      code: 50,
      quote: 46,
      image: 26,
      person: 40,
      outro: 45,
      'x-resource': 90,
      timeline: 50,
      table: 55,
      checklist: 40,
      grid: 50,
      event: 50,
    },
    resourceBand: 'accent',
    resource: {
      footer: 'Save it for later',
      maxSections: 4,
    },
    style: {
      borderWidth: '2px',
    },
    watermark: {
      themes: ['accent', 'dark'],
    },
    logoSvg: DTC_LOGO_SVG,
  },
};
