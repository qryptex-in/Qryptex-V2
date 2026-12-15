pipeline {
  agent any

  options {
    timestamps()
    disableConcurrentBuilds()
    buildDiscarder(logRotator(numToKeepStr: '20'))
    timeout(time: 15, unit: 'MINUTES')
  }

  environment {
    ASTRO_TELEMETRY_DISABLED = '1'
    CI = 'true'
    WRANGLER_HIDE_BANNER = 'true'
    PATH = "${env.WORKSPACE}/.pnpm-bin/node_modules/.bin:${env.PATH}"
  }

  stages {
    stage('Check Toolchain') {
      steps {
        sh '''#!/usr/bin/env bash
          set -euo pipefail
          node -v
          if ! command -v pnpm >/dev/null 2>&1; then
            npm install --no-save --prefix "${WORKSPACE}/.pnpm-bin" pnpm@11
          fi
          pnpm -v
        '''
      }
    }

    stage('Install Dependencies') {
      steps {
        sh '''#!/usr/bin/env bash
          set -euo pipefail
          pnpm install --frozen-lockfile
        '''
      }
    }

    stage('Test & Typecheck') {
      steps {
        sh '''#!/usr/bin/env bash
          set -euo pipefail
          node --experimental-strip-types --test src/lib/chat/runtime-client.test.ts
          pnpm run typecheck
        '''
      }
    }

    stage('Build & SEO Audit') {
      steps {
        sh '''#!/usr/bin/env bash
          set -euo pipefail
          pnpm run build
          pnpm run test:seo
        '''
      }
    }

    stage('Client Secret Scan') {
      steps {
        sh '''#!/usr/bin/env bash
          set -euo pipefail
          if grep -rnE "AIza[A-Za-z0-9_-]{20,}|gsk_[A-Za-z0-9_-]{20,}|QRYPTEX_AI_SIGNING_SECRET|AUTH_SIGNING_SECRET|GEMINI_API_KEY|GROQ_API_KEY|RESEND_API_KEY" dist/client; then
            echo "ERROR: Potential secret leaked into dist/client!" >&2
            exit 1
          fi
          echo "Client bundle secret scan clean."
        '''
      }
    }

    stage('Deploy to Cloudflare Workers') {
      when {
        branch 'main'
      }
      steps {
        withCredentials([
          string(credentialsId: 'cloudflare-api-token', variable: 'CLOUDFLARE_API_TOKEN'),
          string(credentialsId: 'cloudflare-account-id', variable: 'CLOUDFLARE_ACCOUNT_ID')
        ]) {
          sh '''#!/usr/bin/env bash
            set -euo pipefail
            pnpm exec wrangler deploy --keep-vars
          '''
        }
      }
    }

    stage('Post-Deploy Smoke Check') {
      when {
        branch 'main'
      }
      steps {
        sh '''#!/usr/bin/env bash
          set -euo pipefail
          curl -fsS -o /dev/null -w "GET https://qryptex.in -> %{http_code}\n" https://qryptex.in
          chat_status="$(curl -fsS https://qryptex.in/api/chat)"
          echo "GET https://qryptex.in/api/chat -> ${chat_status}"
          echo "${chat_status}" | grep -q '"configured":true'
        '''
      }
    }
  }
}
