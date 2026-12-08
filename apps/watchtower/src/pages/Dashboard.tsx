import type { ServiceCheck } from '@argus/watchtower-contract'
import { ActivityIcon } from 'lucide-react'
import { useServiceChecks } from '../hooks/useServiceChecks'
import ServiceCard from '../components/ServiceCard'
import { AppShell } from '@/components/app-shell'
import { EmptyPage } from '@/components/empty-page'
import { PageHeader } from '@/components/page-header'
import { APPS } from '@/lib/apps'
import { countLine, groupByHost, splitByAttention } from '@/lib/status-board'
import type { ModePreference } from '@/lib/theme-preference'

const SECTIONS = [{ id: 'services', label: 'Services', href: '/', icon: <ActivityIcon /> }]

type Props = {
  mode: ModePreference
  onModeChange: (mode: ModePreference) => void
}

function HostGroups({ checks }: { checks: ServiceCheck[] }) {
  return (
    <>
      {groupByHost(checks).map(([host, hostChecks]) => (
        <div key={host} className="space-y-3">
          <h3 className="text-2xs font-medium uppercase tracking-wider text-muted-foreground">{host}</h3>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            {hostChecks.map((check) => (
              <ServiceCard key={check.service_key} check={check} />
            ))}
          </div>
        </div>
      ))}
    </>
  )
}

export default function Dashboard({ mode, onModeChange }: Props) {
  const { checks, loading, error } = useServiceChecks()

  const { attention, healthy } = splitByAttention(checks)
  const showBoard = !loading && !error && checks.length > 0
  const empty = !loading && !error && checks.length === 0

  return (
    <AppShell
      appName="Watchtower"
      sections={SECTIONS}
      activeSectionId="services"
      apps={APPS}
      currentAppId="watchtower"
      mode={mode}
      onModeChange={onModeChange}
    >
      <div className="mx-auto w-full max-w-3xl space-y-8">
        <PageHeader title="Watchtower" description="Infra health, live from the collector." hideOnPhone />

        {loading && <p className="text-sm text-muted-foreground">Loading…</p>}

        {error && (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        )}

        {empty && (
          <EmptyPage
            icon={<ActivityIcon />}
            title="No service checks yet"
            description="Checks appear here once the collector reports in."
          />
        )}

        {showBoard && <p className="text-sm text-muted-foreground">{countLine(attention.length, healthy.length)}</p>}

        {attention.length > 0 && (
          <section className="space-y-4" aria-labelledby="needs-attention">
            <h2 id="needs-attention" className="text-2xs font-medium uppercase tracking-wider text-muted-foreground">
              Needs attention <span aria-hidden="true">{attention.length}</span>
            </h2>
            <HostGroups checks={attention} />
          </section>
        )}

        {healthy.length > 0 && (
          <section className="space-y-4" aria-labelledby="healthy-services">
            <h2 id="healthy-services" className="text-2xs font-medium uppercase tracking-wider text-muted-foreground">
              Healthy <span aria-hidden="true">{healthy.length}</span>
            </h2>
            <HostGroups checks={healthy} />
          </section>
        )}
      </div>
    </AppShell>
  )
}
