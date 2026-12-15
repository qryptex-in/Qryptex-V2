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
    GITHUB_REPO = 'qryptex-in/Qryptex-V2'
    STATUS_CONTEXT = 'Jenkins CI'
    PATH = "${env.WORKSPACE}/.pnpm-bin/node_modules/.bin:${env.PATH}"
  }

  stages {
    stage('Report GitHub Pending') {
      steps {
        script {
          env.TARGET_SHA = resolveTargetSha()
          reportGitHubStatus('pending', 'Jenkins CI build started')
        }
      }
    }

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
          node --experimental-strip-types --test src/lib/chat/*.test.ts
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
        allOf {
          branch 'main'
          not { changeRequest() }
        }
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
        allOf {
          branch 'main'
          not { changeRequest() }
        }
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

  post {
    success {
      script {
        reportGitHubStatus('success', 'Jenkins CI checks passed')
      }
    }
    failure {
      script {
        reportGitHubStatus('failure', 'Jenkins CI checks failed')
      }
    }
    aborted {
      script {
        reportGitHubStatus('error', 'Jenkins CI build aborted')
      }
    }
  }
}

def resolveTargetSha() {
  def targetSha = ''
  if (env.CHANGE_ID) {
    withCredentials([usernamePassword(credentialsId: 'qryptex-github', usernameVariable: 'GH_USER', passwordVariable: 'GH_TOKEN')]) {
      targetSha = sh(
        script: '''#!/usr/bin/env bash
          set -euo pipefail
          node -e '
            (async () => {
              const res = await fetch(`https://api.github.com/repos/${process.env.GITHUB_REPO}/pulls/${process.env.CHANGE_ID}`, {
                headers: {
                  Authorization: `Bearer ${process.env.GH_TOKEN}`,
                  Accept: "application/vnd.github+json",
                  "User-Agent": "Qryptex-Jenkins-CI"
                }
              });
              if (!res.ok) throw new Error(`GitHub PR lookup failed: HTTP ${res.status}`);
              const data = await res.json();
              process.stdout.write(data.head.sha);
            })().catch((err) => { console.error(err); process.exit(1); });
          '
        ''',
        returnStdout: true
      ).trim()
    }
  }
  if (targetSha) {
    return targetSha
  }
  return sh(script: 'git rev-parse HEAD', returnStdout: true).trim()
}

def reportGitHubStatus(String state, String description) {
  def sha = env.TARGET_SHA ?: ''
  if (!sha) {
    sha = sh(script: 'git rev-parse HEAD', returnStdout: true).trim()
  }
  withCredentials([usernamePassword(credentialsId: 'qryptex-github', usernameVariable: 'GH_USER', passwordVariable: 'GH_TOKEN')]) {
    withEnv(["GH_STATE=${state}", "GH_DESC=${description}", "GH_SHA=${sha}"]) {
      sh '''#!/usr/bin/env bash
        set -euo pipefail
        node -e '
          (async () => {
            const res = await fetch(`https://api.github.com/repos/${process.env.GITHUB_REPO}/statuses/${process.env.GH_SHA}`, {
              method: "POST",
              headers: {
                Authorization: `Bearer ${process.env.GH_TOKEN}`,
                Accept: "application/vnd.github+json",
                "Content-Type": "application/json",
                "User-Agent": "Qryptex-Jenkins-CI"
              },
              body: JSON.stringify({
                state: process.env.GH_STATE,
                target_url: process.env.BUILD_URL || "",
                description: (process.env.GH_DESC || "").slice(0, 140),
                context: process.env.STATUS_CONTEXT
              })
            });
            if (!res.ok) throw new Error(`GitHub status update failed: HTTP ${res.status}`);
            console.log(`GitHub status ${process.env.GH_STATE} -> HTTP ${res.status}`);
          })().catch((err) => { console.error(err); process.exit(1); });
        '
      '''
    }
  }
}
