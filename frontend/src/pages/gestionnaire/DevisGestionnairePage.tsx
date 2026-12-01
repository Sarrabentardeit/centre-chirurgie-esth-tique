import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent, type ReactNode } from 'react'
import {
  Plus, Minus, Trash2, Save, Send, CheckCircle2, FileText, AlertCircle,
  RefreshCw, Search, ChevronDown, ChevronRight,
  Stethoscope, ClipboardList, Scissors, Heart, ArrowLeft, X, FilePenLine,
  User, Mail, Phone, MapPin, Calendar, MessageSquare, Ban, Bell, Pencil, RotateCcw,
  Package, CalendarDays,
} from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { Avatar, AvatarFallback } from '@/components/ui/avatar'
import { Skeleton } from '@/components/ui/skeleton'
import { PageHeader, KpiStrip } from '@/components/PageHeader'
import { EmptyState } from '@/components/EmptyState'
import { StatusBadge } from '@/lib/statusUi'
import { feedbackSuccess, toast } from '@/store/toastStore'
import { cn, formatCurrency, formatDate, formatDateTime, formatDevisListName, formatDevisTitle, formatMcReferenceWithVersion, getDevisDisplayNumber, STATUS_COLORS, dossierStatusLabel, type CurrencyUnit } from '@/lib/utils'
import { useLocation, useNavigate, useParams, useSearchParams } from 'react-router-dom'
import { formatEuroApprox, DEFAULT_TND_PER_EUR } from '@/lib/moneyWords'
import { DEVIS_CHARTE } from '@/lib/devisCharte'
import {
  gestionnaireApi,
  chatApi,
  ApiRequestError,
  type Devis,
  type GestionnairePatientDetail,
  type GestionnaireRapportRow,
  type TndEurRateResponse,
  type PatientListItem,
} from '@/lib/api'
import type { DossierStatus } from '@/types'
import { DiagnosticFormattedView } from '@/components/dossier/DiagnosticFormattedView'
import { FormulairePayloadView, removeFormulaireFileEntry } from '@/components/dossier/FormulairePayloadView'
import { FormulairePayloadEditor } from '@/components/dossier/FormulairePayloadEditor'
import { IdentityFicheEditor } from '@/components/dossier/IdentityFicheEditor'
import { DossierParcoursNav, type DossierAnchor, type DossierParcoursStep } from '@/components/dossier/DossierParcoursNav'
import {
  buildAcceptedDevisConfirmationFields,
} from '@/lib/confirmationReservationMessage'
import { LogistiqueDossierSection } from '@/components/dossier/LogistiqueDossierSection'
import { PlanningSejourDossierSection } from '@/components/dossier/PlanningSejourDossierSection'
import { PostOpDossierSection } from '@/components/dossier/PostOpDossierSection'
import { WhatsAppIcon } from '@/components/icons/WhatsAppIcon'
import { finishWhatsAppPopup, prepareWhatsAppPopup } from '@/lib/whatsappDevis'
import {
  LOGISTIQUE_ESSENTIAL_TOTAL,
  logistiqueDocumentsDoneCount,
  logistiqueEssentialsDoneCount,
  logistiqueIsComplete,
  patientHasPostDevisAccepte,
} from '@/lib/logistiqueChecklist'
import { formatSourceConnaissanceLabel } from '@/lib/sourceConnaissance'
import {
  buildSejourNotes,
  cliniqueNomFromChoice,
  hotelNomFromChoice,
  parseSejourMeta,
  resolveCliniqueFromNom,
  resolveHotelFromNom,
  devisSejourDefaultsFromRapport,
  joursSejourFromNuits,
} from '@/lib/devisSejourNotes'
import {
  DEVIS_EXCLUT_ITEMS,
  DEVIS_INCLUT_ITEMS,
  defaultDrainageNbFromRapport,
  defaultExclutIds,
  defaultInclutIds,
  toggleId,
} from '@/lib/devisOfferInclus'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { ConfirmDialog } from '@/components/ConfirmDialog'
import { PullToRefresh } from '@/components/PullToRefresh'
import { LIST_PAGE_SIZE, PaginationBar, paginateSlice } from '@/components/PaginationBar'
import { cachedFetch, hasCachedData, invalidateCache } from '@/lib/cachedFetch'
import { queryKeys } from '@/lib/queryKeys'
import {
  passageBucket,
  passageDateRaw,
  passageDayLocal,
  passageMonthMeta,
  PASSAGE_BUCKET_LABEL,
  PASSAGE_BUCKET_ORDER,
  startOfTodayLocal,
} from '@/lib/passageDates'
import {
  buildGestionnaireDevisExportHtml,
  mergeDevisCustomContentOnModalSave,
  applyModalInclutExclutDeltaToCustomContent,
  hasPersonalizedDevisLetter,
  devisOfferSegmentPlainText,
  splitDevisCustomContent,
} from '@/lib/devisExportHtml'
import { letterContextFromGestionnairePatient } from '@/lib/devisLetterHtml'
import { inlineHtmlImages } from '@/lib/pdf'

/* ══════════════════════════════════════════════════
   TYPES & HELPERS
══════════════════════════════════════════════════ */
interface LigneDevisForm { description: string; quantite: number; prixUnitaire: number }
type PageView = 'list' | 'detail'

function reopenStatusFor(patient: { statusBeforeAbstention?: string | null }): string {
  if (patient.statusBeforeAbstention && patient.statusBeforeAbstention !== 'abstention') {
    return patient.statusBeforeAbstention
  }
  return 'rapport_genere'
}

const PRESTATIONS_PAR_DEFAUT = [
  'Honoraires Chirurgiens et clinique (nbr de nuitées)',
  'Supp Clinique accompagnateur',
  'Transferts',
  'Hôtel (nbr de nuitées)',
  'Supp Hôtel Accompagnateur',
  'Vêtement de contention (à préciser)',
  'Drainage (nbr de séances)',
  'Soins infirmiers (nbr de passages)',
  'Medicaments',
  'Frais de dossier',
  'Divers et imprévus',
] as const

/** Float DB / JSON (ex. 4999.999999999999) → dinars entiers affichés correctement. */
function normalizeTndDinars(n: number): number {
  if (!Number.isFinite(n)) return 0
  return Math.round(Number(n.toFixed(2)))
}

/** R1 = plus ancien. `rapports` du plus récent au plus ancien. */
function rapportNumero(
  rapports: { id: string }[],
  rapportId: string | null | undefined,
): number | null {
  if (!rapportId || !rapports.length) return null
  const idx = rapports.findIndex((r) => r.id === rapportId)
  if (idx < 0) return null
  return rapports.length - idx
}

/** Accompagnants = adultes accompagnants + enfants (sans la patiente). */
function totalAccompagnantsQty(
  nbAdultes: string,
  nbEnfants: string,
  formPayload?: Record<string, unknown> | null,
): number {
  const accFlag = formPayload?.accompagnant
  if (accFlag === false || accFlag === 'Non' || accFlag === 'non') return 0
  if (accFlag === true || accFlag === 'Oui' || accFlag === 'oui') {
    const a = Number(formPayload?.nbAdultesAccompagnement)
    const e = Number(formPayload?.nbEnfantsAccompagnement)
    const adultesAcc = Number.isFinite(a) && a >= 0 ? Math.floor(a) : 0
    const enfants = Number.isFinite(e) && e >= 0 ? Math.floor(e) : 0
    return adultesAcc + enfants
  }
  // Rapport / notes séjour : nbAdultes = accompagnants uniquement (sans la patiente)
  const adults = Number(nbAdultes)
  const enfants = Number(nbEnfants)
  const a = Number.isFinite(adults) ? Math.floor(adults) : 0
  const e = Number.isFinite(enfants) ? Math.floor(enfants) : 0
  return Math.max(0, a + e)
}

const LIGNE_SUPP_CLINIQUE_ACCOMP = 'Supp Clinique accompagnateur'
const LIGNE_SUPP_HOTEL_ACCOMP = 'Supp Hôtel Accompagnateur'
const LIGNE_HOTEL_NUITEES = 'Hôtel (nbr de nuitées)'
const LIGNE_DRAINAGE = 'Drainage (nbr de séances)'

/** Qté drainage depuis le rapport médecin (0 si drainage non prescrit). */
function drainageQtyFromRapport(rap?: {
  drainage?: boolean | null
  nbSeancesDrainage?: number | null
} | null): number | null {
  if (!rap) return null
  if (rap.drainage === false) return 0
  if (rap.nbSeancesDrainage != null && Number.isFinite(Number(rap.nbSeancesDrainage))) {
    return Math.max(0, Math.floor(Number(rap.nbSeancesDrainage)))
  }
  return null
}

/** P.U. 1re ligne = forfait médecin ; Qté hôtel / supp / drainage = rapport + formulaire. */
function buildDefaultLignes(opts?: {
  honorairesChirCliniquePu?: number
  qteSuppCliniqueAccomp?: number
  qteHotelNuits?: number
  qteDrainage?: number
}): LigneDevisForm[] {
  const pu0 =
    typeof opts?.honorairesChirCliniquePu === 'number' &&
    Number.isFinite(opts.honorairesChirCliniquePu) &&
    opts.honorairesChirCliniquePu > 0
      ? normalizeTndDinars(opts.honorairesChirCliniquePu)
      : 0
  const qteSupp =
    typeof opts?.qteSuppCliniqueAccomp === 'number' && Number.isFinite(opts.qteSuppCliniqueAccomp)
      ? Math.max(0, Math.floor(opts.qteSuppCliniqueAccomp))
      : 1
  const qteHotel =
    typeof opts?.qteHotelNuits === 'number' && Number.isFinite(opts.qteHotelNuits)
      ? Math.max(0, Math.floor(opts.qteHotelNuits))
      : 1
  const qteDrainage =
    typeof opts?.qteDrainage === 'number' && Number.isFinite(opts.qteDrainage)
      ? Math.max(0, Math.floor(opts.qteDrainage))
      : 1

  return PRESTATIONS_PAR_DEFAUT.map((description, i) => {
    let quantite = 1
    if (description === LIGNE_SUPP_CLINIQUE_ACCOMP || description === LIGNE_SUPP_HOTEL_ACCOMP) {
      quantite = qteSupp
    }
    if (description === LIGNE_HOTEL_NUITEES) quantite = qteHotel
    if (description === LIGNE_DRAINAGE) quantite = qteDrainage
    return {
      description,
      quantite,
      prixUnitaire: i === 0 ? pu0 : 0,
    }
  })
}

/** Applique les données rapport sur les lignes existantes (conserve descriptions / PU hors forfait). */
function applyRapportToExistingLignes(
  lignes: LigneDevisForm[],
  opts: {
    honorairesChirCliniquePu?: number
    qteSuppCliniqueAccomp?: number
    qteHotelNuits?: number | null
    qteDrainage?: number | null
  },
): LigneDevisForm[] {
  return lignes.map((l, i) => {
    let quantite = l.quantite
    let prixUnitaire = l.prixUnitaire
    if (
      i === 0 &&
      typeof opts.honorairesChirCliniquePu === 'number' &&
      Number.isFinite(opts.honorairesChirCliniquePu) &&
      opts.honorairesChirCliniquePu > 0
    ) {
      prixUnitaire = normalizeTndDinars(opts.honorairesChirCliniquePu)
    }
    if (l.description === LIGNE_SUPP_CLINIQUE_ACCOMP || l.description === LIGNE_SUPP_HOTEL_ACCOMP) {
      if (typeof opts.qteSuppCliniqueAccomp === 'number' && Number.isFinite(opts.qteSuppCliniqueAccomp)) {
        quantite = Math.max(0, Math.floor(opts.qteSuppCliniqueAccomp))
      }
    }
    if (l.description === LIGNE_HOTEL_NUITEES && opts.qteHotelNuits != null && Number.isFinite(opts.qteHotelNuits)) {
      quantite = Math.max(0, Math.floor(opts.qteHotelNuits))
    }
    if (l.description === LIGNE_DRAINAGE && opts.qteDrainage != null && Number.isFinite(opts.qteDrainage)) {
      quantite = Math.max(0, Math.floor(opts.qteDrainage))
    }
    return { ...l, quantite, prixUnitaire }
  })
}

const STATUTS_DEVIS = [
  'rapport_genere', 'rapport_modifie', 'devis_preparation', 'devis_envoye', 'devis_accepte',
  'date_reservee', 'logistique', 'intervention', 'post_op', 'suivi_termine',
]

/** Statut affiché dans filtres/KPI : un devis accepté prime sur les versions plus récentes envoyées. */
function primaryDevisStatut(
  devis: Array<{ statut?: string | null }> | undefined | null,
): 'brouillon' | 'envoye' | 'accepte' | 'refuse' | 'remplace' | null {
  if (!devis?.length) return null
  if (devis.some((d) => d.statut === 'accepte')) return 'accepte'
  if (devis.some((d) => d.statut === 'envoye')) return 'envoye'
  if (devis.some((d) => d.statut === 'brouillon')) return 'brouillon'
  if (devis.some((d) => d.statut === 'refuse')) return 'refuse'
  if (devis.some((d) => d.statut === 'remplace')) return 'remplace'
  return null
}

/** Devis « principal » (même priorité que le KPI), pas forcément le plus récent créé. */
function primaryDevisOf<T extends { statut?: string | null; dateCreation?: string }>(
  devis: T[] | undefined | null,
): T | null {
  if (!devis?.length) return null
  const statut = primaryDevisStatut(devis)
  if (!statut) return devis[0] ?? null
  return devis.find((d) => d.statut === statut) ?? devis[0] ?? null
}

/** « Non traiter » = pas encore envoyé / accepté (sans devis, brouillon, remplacé, refusé). */
function isDevisNonTraiter(
  devis: Array<{ statut?: string | null }> | undefined | null,
): boolean {
  const statut = primaryDevisStatut(devis)
  return statut !== 'envoye' && statut !== 'accepte'
}

/** En attente et aucun devis envoyé consulté par la patiente. */
function isDevisNonConsulte(
  devis: Array<{ statut?: string | null; vuParPatientAt?: string | null }> | undefined | null,
): boolean {
  if (primaryDevisStatut(devis) !== 'envoye' || !devis?.length) return false
  return !devis.some((d) => d.statut === 'envoye' && d.vuParPatientAt)
}

/** En attente et au moins un devis envoyé déjà consulté. */
function isDevisConsulte(
  devis: Array<{ statut?: string | null; vuParPatientAt?: string | null }> | undefined | null,
): boolean {
  if (primaryDevisStatut(devis) !== 'envoye' || !devis?.length) return false
  return devis.some((d) => d.statut === 'envoye' && d.vuParPatientAt)
}

/** Repli si l’API Communication est indisponible. */
const ABSTENTION_MESSAGE_FALLBACK = `Chère Madame,
Merci encore pour votre intérêt et la confiance que vous témoignez envers le cabinet du Dr CHENNOUFI.
Après un examen attentif de vos photos et de votre dossier médical, nous sommes au regret de vous informer que le Dr CHENNOUFI a pris la décision de ne pas intervenir dans votre cas.
Cette décision relève d’une démarche éthique et professionnelle, guidée par son exigence de sécurité, de résultats cohérents et d’adéquation avec sa pratique chirurgicale.
Nous vous remercions de votre compréhension et vous souhaitons le meilleur dans la poursuite de votre démarche.
Je vous souhaite une excellente journée.
Bien cordialement,
Houda Chennoufi
Conciergerie & coordination patients
Cabinet du Dr Mehdi Chennoufi
Chirurgie Esthétique, Plastique et Réparatrice
SCULPTURE, SMOOTH & SMILE`

const DEVIS_RAPPEL_MESSAGE_FALLBACK = `Bonjour Madame,
Je me permets de revenir vers vous suite à l’envoi du devis concernant votre projet chirurgical avec le Dr Chennoufi.
N’ayant pas encore eu de retour de votre part, je souhaitais savoir si le diagnostic proposé, l’intervention envisagée ainsi que le devis transmis correspondent à vos attentes, ou si certains points mériteraient d’être clarifiés.
Nous restons bien entendu entièrement disponibles pour répondre à vos questions, vous apporter des informations complémentaires et, si vous le souhaitez, organiser un échange téléphonique afin de discuter plus sereinement de votre projet et de l’organisation de votre séjour médical.
N’hésitez pas à me faire part de votre retour, même bref; il nous est précieux pour vous accompagner au mieux.
Horaires de travail : Mardi, Mercredi & Jeudi de 09 à 15h (heure locale)
Au plaisir de vous lire,
Bien cordialement,
Houda CHENNOUFI
Conciergerie & coordination patients
Cabinet du Dr Mehdi Chennoufi
Chirurgie Esthétique, Plastique et Réparatrice
SCULPTURE, SMOOTH & SMILE`

/** Message prérempli → médecin (court). */
const DEMANDE_MAJ_RAPPORT_FALLBACK = `Bonjour Docteur,

Pouvez-vous générer un nouveau rapport médical pour la patiente {fullName} (dossier {dossier}) ?

Le devis v1 reste conservé.`

function applyTemplateVars(content: string, fullName: string, dossierNumber = '') {
  const parts = fullName.trim().split(/\s+/)
  const prenom = parts[0] ?? ''
  const nom = parts.slice(1).join(' ')
  return content
    .split('{fullName}').join(fullName.trim())
    .split('{prenom}').join(prenom)
    .split('{nom}').join(nom)
    .split('{dossier}').join(dossierNumber)
    .split('{reason}').join('')
}

/** Aligné sur `assertPatientReadyForDevis` (backend). */
const DEVIS_READY_STATUSES = [
  'rapport_genere',
  'rapport_modifie',
  'devis_preparation',
  'devis_envoye',
  'devis_accepte',
  'date_reservee',
  'logistique',
  'intervention',
] as const

/** Statuts où « Annuler l’acceptation » n’a plus de sens (séjour réalisé). */
const DEVIS_CANCEL_ACCEPT_BLOCKED = ['post_op', 'suivi_termine'] as const

/** Dossier avancé mais deal encore vivant → libellé « Corriger le devis ». */
const DEVIS_CORRECTIVE_STATUSES = [
  'date_reservee',
  'logistique',
  'intervention',
] as const

function canPatientHaveDevis(status: string): boolean {
  return (DEVIS_READY_STATUSES as readonly string[]).includes(status)
}

function canCancelDevisAccept(status: string): boolean {
  return !(DEVIS_CANCEL_ACCEPT_BLOCKED as readonly string[]).includes(status)
}

function isCorrectiveDevisStage(status: string): boolean {
  return (DEVIS_CORRECTIVE_STATUSES as readonly string[]).includes(status)
}

function devisBlockedHint(status: string): string {
  if (
    status === 'nouveau' ||
    status === 'formulaire_en_cours' ||
    status === 'formulaire_complete' ||
    status === 'en_analyse'
  ) {
    return 'Rapport médical requis avant devis.'
  }
  if (status === 'post_op' || status === 'suivi_termine') {
    return 'Dossier en post-op / terminé : plus de nouvelle version de devis.'
  }
  if (status === 'abstention') return 'Dossier en abstention.'
  return 'Impossible de créer un devis à ce stade.'
}

function apiErrorMessage(e: unknown): string {
  if (e instanceof ApiRequestError) {
    if (e.code === 'PATIENT_NOT_READY' || e.code === 'DOSSIER_TOO_FAR') return e.message
    if (e.issues) {
      const parts = Object.entries(e.issues).flatMap(([field, msgs]) =>
        msgs.map((m) => `${field}: ${m}`),
      )
      if (parts.length) return parts.join(' · ')
    }
    return e.message
  }
  return e instanceof Error ? e.message : 'Erreur.'
}

function initials(name: string) {
  const p = name.trim().split(/\s+/).filter(Boolean)
  if (!p.length) return '?'
  return p.length === 1 ? p[0].slice(0, 2).toUpperCase() : `${p[0][0]}${p[p.length - 1][0]}`.toUpperCase()
}

/* ══════════════════════════════════════════════════
   COMPOSANT : Section repliable (Dossier)
══════════════════════════════════════════════════ */
function Section({
  id,
  icon,
  title,
  count,
  children,
  defaultOpen = false,
  open: controlledOpen,
  onOpenChange,
  highlight = false,
}: {
  id?: string
  icon: ReactNode
  title: string
  count?: number
  children: ReactNode
  defaultOpen?: boolean
  open?: boolean
  onOpenChange?: (open: boolean) => void
  highlight?: boolean
}) {
  const [internalOpen, setInternalOpen] = useState(defaultOpen)
  const isControlled = controlledOpen !== undefined
  const open = isControlled ? controlledOpen : internalOpen
  const setOpen = (next: boolean) => {
    onOpenChange?.(next)
    if (!isControlled) setInternalOpen(next)
  }
  return (
    <section
      id={id}
      className={cn(
        'rounded-2xl border border-slate-200/80 bg-white shadow-sm overflow-hidden scroll-mt-24',
        highlight && 'ring-2 ring-brand-400 ring-offset-2',
      )}
    >
      <button
        type="button"
        onClick={() => setOpen(!open)}
        className="w-full flex items-center gap-3 px-4 sm:px-5 py-3.5 hover:bg-slate-50/90 transition-colors"
      >
        <span className="flex h-8 w-8 items-center justify-center rounded-lg bg-brand-50 text-brand-700 shrink-0">
          {icon}
        </span>
        <span className="text-sm font-semibold text-slate-900 flex-1 text-left">{title}</span>
        {count !== undefined && (
          <span className="text-[11px] font-semibold text-slate-500 bg-slate-100 rounded-full px-2.5 py-0.5 mr-1">
            {count}
          </span>
        )}
        {open
          ? <ChevronDown className="h-4 w-4 text-slate-400 shrink-0" />
          : <ChevronRight className="h-4 w-4 text-slate-400 shrink-0" />}
      </button>
      {open && (
        <div className="border-t border-slate-100 px-4 sm:px-5 py-5 bg-gradient-to-b from-white to-slate-50/40">
          {children}
        </div>
      )}
    </section>
  )
}

/* ══════════════════════════════════════════════════
   COMPOSANT : Rapport (dans dossier)
══════════════════════════════════════════════════ */
function RapportView({ r, currency }: { r: GestionnaireRapportRow; currency: CurrencyUnit }) {
  const interventions = r.interventionsRecommandees ?? []
  const examens = r.examensDemandes ?? []
  return (
    <div className="space-y-4">
      {r.changementDemande?.trim() && (
        <div className="rounded-xl border border-[#e8d9c8] bg-[#faf6f1] px-4 py-3">
          <div className="flex items-center gap-2 mb-1.5">
            <p className="text-xs font-semibold text-[#6b4a2e]">Retour de la patiente</p>
            <span className="text-[10px] font-medium text-slate-500 bg-white/80 border border-slate-200 rounded-full px-2 py-0.5">
              Note interne
            </span>
          </div>
          <p className="text-sm text-slate-800 leading-relaxed whitespace-pre-wrap">{r.changementDemande}</p>
        </div>
      )}
      {r.diagnostic?.trim() && (
        <div>
          <p className="flex items-center gap-1.5 text-[11px] font-bold text-slate-400 uppercase tracking-wide mb-2">
            <Heart className="h-3 w-3 text-rose-400" /> Diagnostic
          </p>
          <div className="text-sm bg-slate-50 rounded-xl px-4 py-3">
            <DiagnosticFormattedView
              text={r.diagnostic}
              interventionLabels={interventions}
            />
          </div>
        </div>
      )}
      {interventions.length > 0 && (
        <div>
          <p className="flex items-center gap-1.5 text-[11px] font-bold text-slate-400 uppercase tracking-wide mb-2">
            <Scissors className="h-3 w-3 text-indigo-400" /> Interventions recommandées
          </p>
          <div className="flex flex-wrap gap-2">
            {interventions.map((v) => (
              <span key={v} className="text-xs font-medium text-indigo-700 bg-indigo-50 border border-indigo-100 rounded-lg px-3 py-1.5">
                {v}
              </span>
            ))}
          </div>
        </div>
      )}
      {(r.nuitsClinique != null || r.nuitsPreoperatoires != null || r.nuitsHotel != null || r.vetementContention != null || r.anesthesieGenerale != null || r.drainage != null || r.dureeSejourTunisie != null || r.nbAdultesSejour != null) && (
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
          <div className="rounded-lg border border-cyan-100 bg-cyan-50/70 px-3 py-2.5">
            <p className="text-[11px] uppercase tracking-wide font-semibold text-cyan-700 mb-1">Nuit préparatoire en clinique</p>
            <p className="text-sm font-semibold text-cyan-900">
              {r.nuitsPreoperatoires != null ? `${r.nuitsPreoperatoires} nuit(s)` : 'Non précisé'}
            </p>
          </div>
          <div className="rounded-lg border border-cyan-100 bg-cyan-50/70 px-3 py-2.5">
            <p className="text-[11px] uppercase tracking-wide font-semibold text-cyan-700 mb-1">Nuits postopératoires</p>
            <p className="text-sm font-semibold text-cyan-900">
              {r.nuitsClinique != null ? `${r.nuitsClinique} nuit(s)` : 'Non précisé'}
            </p>
          </div>
          <div className="rounded-lg border border-cyan-100 bg-cyan-50/70 px-3 py-2.5">
            <p className="text-[11px] uppercase tracking-wide font-semibold text-cyan-700 mb-1">Nuit de convalescence à l&apos;hôtel</p>
            <p className="text-sm font-semibold text-cyan-900">
              {r.nuitsHotel != null ? `${r.nuitsHotel} nuit(s)` : 'Non précisé'}
            </p>
          </div>
          <div className="rounded-lg border border-indigo-100 bg-indigo-50/70 px-3 py-2.5">
            <p className="text-[11px] uppercase tracking-wide font-semibold text-indigo-700 mb-1">Anesthésie générale</p>
            <p className="text-sm font-semibold text-indigo-900">
              {r.anesthesieGenerale ? 'Oui' : 'Non'}
            </p>
          </div>
          <div className="rounded-lg border border-indigo-100 bg-indigo-50/70 px-3 py-2.5">
            <p className="text-[11px] uppercase tracking-wide font-semibold text-indigo-700 mb-1">Vêtement de contention</p>
            <p className="text-sm font-semibold text-indigo-900">
              {r.vetementContention == null ? 'Non précisé' : r.vetementContention ? 'Oui' : 'Non'}
            </p>
          </div>
          <div className="rounded-lg border border-indigo-100 bg-indigo-50/70 px-3 py-2.5">
            <p className="text-[11px] uppercase tracking-wide font-semibold text-indigo-700 mb-1">Drainage</p>
            <p className="text-sm font-semibold text-indigo-900">
              {r.drainage == null
                ? 'Non précisé'
                : r.drainage
                  ? `Oui${r.nbSeancesDrainage != null ? ` · ${r.nbSeancesDrainage} séance(s)` : ''}`
                  : 'Non'}
            </p>
          </div>
          {r.dureeSejourTunisie != null && (
            <div className="rounded-lg border border-teal-100 bg-teal-50/70 px-3 py-2.5">
              <p className="text-[11px] uppercase tracking-wide font-semibold text-teal-700 mb-1">Séjour global Tunisie</p>
              <p className="text-sm font-semibold text-teal-900">
                {r.dureeSejourTunisie} nuit(s)
              </p>
            </div>
          )}
          {(r.nbAdultesSejour != null || r.nbEnfantsSejour != null) && (
            <div className="rounded-lg border border-violet-100 bg-violet-50/70 px-3 py-2.5">
              <p className="text-[11px] uppercase tracking-wide font-semibold text-violet-700 mb-1">Accompagnants</p>
              <p className="text-sm font-semibold text-violet-900">
                {r.nbAdultesSejour ?? '—'} adulte(s) · {r.nbEnfantsSejour ?? 0} enfant(s)
              </p>
            </div>
          )}
        </div>
      )}
      {examens.length > 0 && (
        <div className="rounded-xl border border-sky-100 bg-sky-50/70 px-4 py-3">
          <p className="text-xs font-semibold text-sky-700 mb-2">Examens médicaux demandés</p>
          <ul className="space-y-1.5">
            {examens.map((examen) => (
              <li key={examen} className="text-sm text-sky-900 flex items-start gap-2">
                <CheckCircle2 className="h-3.5 w-3.5 mt-0.5 shrink-0 text-sky-600" />
                <span>{examen}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
      {r.valeurMedicale?.trim() && (
        <div className="rounded-xl bg-amber-50 border border-amber-100 px-4 py-3">
          <p className="text-xs font-semibold text-amber-700 mb-1">Valorisation médicale</p>
          <p className="text-sm text-amber-800 leading-relaxed">{r.valeurMedicale}</p>
        </div>
      )}
      {r.forfaitPropose != null && r.forfaitPropose > 0 && (
        <div className="flex items-center justify-between rounded-xl bg-brand-50 border border-brand-100 px-4 py-3">
          <span className="text-sm font-medium text-brand-600">Forfait suggéré</span>
          <span className="text-xl font-bold text-brand-700">{formatCurrency(r.forfaitPropose, currency)}</span>
        </div>
      )}
      {r.notes?.trim() && (
        <p className="text-sm text-slate-400 italic bg-slate-50 rounded-xl px-4 py-3">{r.notes}</p>
      )}
    </div>
  )
}

/* ══════════════════════════════════════════════════
   COMPOSANT : Modal Devis
══════════════════════════════════════════════════ */
interface DevisModalProps {
  onClose: () => void
  patientName: string
  existingDevis: Devis | null
  isEditing: boolean
  lignes: LigneDevisForm[]
  addLigne: () => void
  removeLigne: (i: number) => void
  updateLigne: (i: number, f: keyof LigneDevisForm, v: string | number) => void
  total: number
  cliniqueChoice: string; setCliniqueChoice: (v: string) => void
  cliniqueAutre: string; setCliniqueAutre: (v: string) => void
  cliniqueNuits: string; setCliniqueNuits: (v: string) => void
  hotelChoice: string; setHotelChoice: (v: string) => void
  hotelAutre: string; setHotelAutre: (v: string) => void
  hotelNuits: string; setHotelNuits: (v: string) => void
  nbAdultes: string; setNbAdultes: (v: string) => void
  nbEnfants: string; setNbEnfants: (v: string) => void
  dureeSejourTotale: string; setDureeSejourTotale: (v: string) => void
  notesSejour: string; setNotesSejour: (v: string) => void
  inclutIds: string[]; setInclutIds: (v: string[] | ((prev: string[]) => string[])) => void
  exclutIds: string[]; setExclutIds: (v: string[] | ((prev: string[]) => string[])) => void
  drainageNb: number; setDrainageNb: (v: number | ((prev: number) => number)) => void
  contentionDetail: string; setContentionDetail: (v: string) => void
  sent: boolean; savedDraft: boolean; autoSaving?: boolean; actionLoading: boolean
  onSend: () => void; onSaveDraft: () => void
  onDelete: () => void
  canDelete: boolean
  canSend?: boolean
  onWhatsApp?: () => void
  whatsAppNeedsConfirm?: boolean
  hasPhone?: boolean
  onCustomize: () => void
  title?: string
  hint?: string
  currency: CurrencyUnit
  tauxEur: TndEurRateResponse | null
  formError?: string | null
  cliniqueNomInvalid?: boolean
  hotelNomInvalid?: boolean
  readOnly?: boolean
  onCreateVersion?: () => void
  createVersionLabel?: string
}

function DevisModal({
  onClose, patientName, existingDevis, isEditing,
  lignes, addLigne, removeLigne, updateLigne, total,
  cliniqueChoice, setCliniqueChoice, cliniqueAutre, setCliniqueAutre,
  cliniqueNuits, setCliniqueNuits,
  hotelChoice, setHotelChoice, hotelAutre, setHotelAutre,
  hotelNuits, setHotelNuits,
  nbAdultes, setNbAdultes,
  nbEnfants, setNbEnfants,
  dureeSejourTotale,
  notesSejour, setNotesSejour,
  inclutIds, setInclutIds,
  exclutIds, setExclutIds,
  drainageNb, setDrainageNb,
  contentionDetail, setContentionDetail,
  sent, savedDraft, autoSaving = false, actionLoading, onSend, onSaveDraft, onDelete, canDelete, canSend = true, onWhatsApp, whatsAppNeedsConfirm = false, hasPhone = false, onCustomize, currency,
  tauxEur,
  formError = null,
  cliniqueNomInvalid = false,
  hotelNomInvalid = false,
  title,
  hint,
  readOnly = false,
  onCreateVersion,
  createVersionLabel = 'Nouvelle version',
}: DevisModalProps) {
  const tndPerEur = tauxEur?.tndPerEur ?? DEFAULT_TND_PER_EUR
  const euroLabel = formatEuroApprox(total, tndPerEur)
  const [confirmSendOpen, setConfirmSendOpen] = useState(false)
  const [confirmWhatsAppOpen, setConfirmWhatsAppOpen] = useState(false)
  const bodyScrollRef = useRef<HTMLDivElement>(null)
  const bodyScrollTopRef = useRef(0)

  useLayoutEffect(() => {
    const el = bodyScrollRef.current
    if (el) el.scrollTop = bodyScrollTopRef.current
  }, [autoSaving, savedDraft])
  // Fermer sur Escape
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !confirmSendOpen && !confirmWhatsAppOpen) onClose()
    }
    document.addEventListener('keydown', handler)
    return () => document.removeEventListener('keydown', handler)
  }, [onClose, confirmSendOpen, confirmWhatsAppOpen])

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4 pt-[max(1rem,env(safe-area-inset-top))] pb-[max(1rem,env(safe-area-inset-bottom))]"
      onClick={(e) => { if (e.target === e.currentTarget) onClose() }}
    >
      {/* Backdrop */}
      <div className="absolute inset-0 bg-slate-900/40 backdrop-blur-sm" />

      {/* Carte modale */}
      <div className="relative z-10 w-full max-w-5xl max-h-[min(94dvh,94vh)] flex flex-col bg-white rounded-2xl shadow-2xl overflow-hidden">

        {/* Header */}
        <div className="flex items-center justify-between px-4 sm:px-6 py-4 border-b border-slate-200 shrink-0">
          <div>
            <h2 className="text-base font-bold text-slate-900">
              {title
                ?? (existingDevis?.statut === 'brouillon' || isEditing ? 'Modifier le devis' : 'Nouveau devis')}
            </h2>
            <p className="text-xs text-slate-400 mt-0.5">{patientName}</p>
            {hint && (
              <p className="text-[11px] text-brand-800 mt-1 font-medium">{hint}</p>
            )}
            {!readOnly && (
              <p className="text-[11px] mt-1 font-medium min-h-[1rem] leading-4">
                {autoSaving
                  ? <span className="text-slate-400">Enregistrement…</span>
                  : savedDraft
                    ? <span className="text-emerald-600">Enregistré</span>
                    : <span className="invisible">Enregistrement…</span>}
              </p>
            )}
          </div>
          <button
            onClick={onClose}
            className="p-2 rounded-lg text-slate-400 hover:text-slate-700 hover:bg-slate-100 transition-colors"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        {/* Corps scrollable */}
        <div
          ref={bodyScrollRef}
          className="flex-1 overflow-y-auto px-4 sm:px-6 py-5 space-y-6"
          onScroll={(e) => { bodyScrollTopRef.current = e.currentTarget.scrollTop }}
        >
          <div className={cn(readOnly && 'pointer-events-none select-text')}>

          {/* Tableau des prestations */}
          <div>
            <p className="text-xs font-bold text-slate-500 uppercase tracking-wide mb-3">Prestations</p>
            <div className="border border-slate-200 rounded-xl overflow-hidden">
              <div className="hidden sm:grid grid-cols-12 bg-slate-50 px-4 py-2.5 text-[11px] font-bold text-slate-500 uppercase tracking-wide">
                <div className="col-span-5">Désignation</div>
                <div className="col-span-2 text-center">Qté</div>
                <div className="col-span-2 text-right">P.U. (TND)</div>
                <div className="col-span-2 text-right">Total</div>
                <div className="col-span-1" />
              </div>
              <div className="divide-y divide-slate-100">
                {lignes.map((ligne, i) => (
                  <div key={i} className="flex flex-col gap-2 p-3 sm:grid sm:grid-cols-12 sm:gap-1.5 sm:items-center">
                    <Input
                      className="sm:col-span-5 h-10 sm:h-8 text-sm border-slate-200 focus:border-brand-400"
                      placeholder="Description de la prestation"
                      value={ligne.description}
                      onChange={(e) => updateLigne(i, 'description', e.target.value)}
                    />
                    <div className="grid grid-cols-3 gap-2 sm:contents">
                      <div className="sm:col-span-2">
                        <label className="text-[10px] text-slate-400 sm:hidden mb-0.5 block">Qté</label>
                        <Input
                          className="h-10 sm:h-8 text-sm text-center border-slate-200"
                          type="number" min={0} value={ligne.quantite}
                          onChange={(e) => {
                            const n = parseInt(e.target.value, 10)
                            updateLigne(i, 'quantite', Number.isFinite(n) ? Math.max(0, n) : 0)
                          }}
                        />
                      </div>
                      <div className="sm:col-span-2">
                        <label className="text-[10px] text-slate-400 sm:hidden mb-0.5 block">P.U.</label>
                        <Input
                          className="h-10 sm:h-8 text-sm text-right border-slate-200"
                          type="number" min={0} step={1} value={ligne.prixUnitaire}
                          onChange={(e) => {
                            const raw = e.target.value
                            const v = raw === '' ? 0 : Number.parseFloat(raw)
                            updateLigne(
                              i,
                              'prixUnitaire',
                              Number.isFinite(v) ? normalizeTndDinars(v) : 0
                            )
                          }}
                        />
                      </div>
                      <div className="sm:col-span-2 flex flex-col justify-center text-right">
                        <label className="text-[10px] text-slate-400 sm:hidden mb-0.5 block">Total</label>
                        <span className="text-xs font-semibold text-slate-600 pr-1">
                          {formatCurrency(ligne.quantite * ligne.prixUnitaire, currency)}
                        </span>
                      </div>
                    </div>
                    <button
                      type="button" onClick={() => removeLigne(i)}
                      className="sm:col-span-1 flex justify-end sm:justify-center text-slate-300 hover:text-red-400 transition-colors min-h-10 sm:min-h-0 items-center"
                    >
                      <Trash2 className="h-4 w-4" />
                      <span className="text-xs ml-1 sm:hidden">Supprimer</span>
                    </button>
                  </div>
                ))}
              </div>
              <div
                className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-1 px-4 py-3"
                style={{ backgroundColor: DEVIS_CHARTE.teal }}
              >
                <span className="text-xs font-semibold" style={{ color: DEVIS_CHARTE.rose }}>TOTAL ESTIMATIF</span>
                <div className="text-right">
                  <span className="text-base font-bold" style={{ color: DEVIS_CHARTE.white }}>{formatCurrency(total, currency)}</span>
                  {total > 0 && (
                    <p className="text-sm font-medium mt-0.5" style={{ color: DEVIS_CHARTE.cream }}>
                      ≈ {euroLabel}
                      <span className="font-normal text-xs ml-1.5 opacity-80" style={{ color: DEVIS_CHARTE.rose }}>
                        (taux du {tauxEur?.date ?? '…'}
                        {tauxEur?.source === 'fallback' ? ', indicatif' : ''})
                      </span>
                    </p>
                  )}
                </div>
              </div>
            </div>

            {!readOnly && (
            <button
              type="button" onClick={addLigne}
              className="mt-3 flex items-center gap-1.5 text-xs font-semibold text-brand-600 hover:text-brand-700 transition-colors"
            >
              <Plus className="h-3.5 w-3.5" /> Ajouter une ligne
            </button>
            )}
          </div>

          {/* Informations séjour */}
          <div>
            <p className="text-xs font-bold text-slate-500 uppercase tracking-wide mb-3">Informations séjour</p>
            <div className="space-y-4">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div className={cn(
                  'rounded-xl border bg-slate-50/50 p-4 space-y-3',
                  cliniqueNomInvalid ? 'border-red-300' : 'border-slate-200',
                )}>
                  <p className="text-xs font-bold text-slate-600 uppercase tracking-wide">🏥 Séjour clinique</p>
                  <div>
                    <label className="text-xs font-semibold text-slate-500 block mb-1">
                      Nom de la clinique <span className="text-destructive">*</span>
                    </label>
                    <Select
                      value={cliniqueChoice || undefined}
                      onValueChange={(v) => {
                        setCliniqueChoice(v)
                        if (v !== 'autre') setCliniqueAutre('')
                      }}
                    >
                      <SelectTrigger className={cn(
                        'h-9 text-sm bg-white',
                        cliniqueNomInvalid ? 'border-red-400' : 'border-slate-200',
                      )}>
                        <SelectValue placeholder="Choisir une clinique" />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="didon">Didon Clinic Soukra</SelectItem>
                        <SelectItem value="amen">Clinique Amen La Marsa</SelectItem>
                        <SelectItem value="autre">Autre</SelectItem>
                      </SelectContent>
                    </Select>
                    {cliniqueChoice === 'autre' && (
                      <Input
                        className={cn(
                          'h-9 text-sm bg-white mt-2',
                          cliniqueNomInvalid ? 'border-red-400' : 'border-slate-200',
                        )}
                        placeholder="Nom de la clinique"
                        value={cliniqueAutre}
                        onChange={(e) => setCliniqueAutre(e.target.value)}
                      />
                    )}
                    {cliniqueNomInvalid && (
                      <p className="text-[11px] text-destructive mt-1">Clinique obligatoire</p>
                    )}
                  </div>
                  <div>
                    <label className="text-xs font-semibold text-slate-500 block mb-1">Nombre de nuits</label>
                    <Input
                      className="h-9 text-sm border-slate-200 bg-white"
                      type="number"
                      min={0}
                      step={1}
                      placeholder="Ex. : 2"
                      value={cliniqueNuits}
                      onChange={(e) => setCliniqueNuits(e.target.value)}
                    />
                    <p className="text-[11px] text-slate-400 mt-1">Nuits en clinique</p>
                  </div>
                </div>
                <div className={cn(
                  'rounded-xl border bg-slate-50/50 p-4 space-y-3',
                  hotelNomInvalid ? 'border-red-300' : 'border-slate-200',
                )}>
                  <p className="text-xs font-bold text-slate-600 uppercase tracking-wide">🏨 Hôtel</p>
                  <div>
                    <label className="text-xs font-semibold text-slate-500 block mb-1">
                      Nom de l&apos;hôtel <span className="text-destructive">*</span>
                    </label>
                    <Select
                      value={hotelChoice || undefined}
                      onValueChange={(v) => {
                        setHotelChoice(v)
                        if (v !== 'autre') setHotelAutre('')
                        if (v === 'aucun') setHotelNuits('0')
                      }}
                    >
                      <SelectTrigger className={cn(
                        'h-9 text-sm bg-white',
                        hotelNomInvalid ? 'border-red-400' : 'border-slate-200',
                      )}>
                        <SelectValue placeholder="Choisir un hôtel" />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="mouradi">Mouradi Gammarth</SelectItem>
                        <SelectItem value="darMarsa">Hotel Dar Marsa La Marsa</SelectItem>
                        <SelectItem value="aucun">Aucun (séjour géré par la patiente)</SelectItem>
                        <SelectItem value="autre">Autre</SelectItem>
                      </SelectContent>
                    </Select>
                    {hotelChoice === 'autre' && (
                      <Input
                        className={cn(
                          'h-9 text-sm bg-white mt-2',
                          hotelNomInvalid ? 'border-red-400' : 'border-slate-200',
                        )}
                        placeholder="Nom de l'hôtel"
                        value={hotelAutre}
                        onChange={(e) => setHotelAutre(e.target.value)}
                      />
                    )}
                    {hotelChoice === 'aucun' && (
                      <p className="text-[11px] text-slate-500 mt-1.5">
                        Pas d’hôtel cabinet — convalescence prise en charge par la patiente.
                      </p>
                    )}
                    {hotelNomInvalid && (
                      <p className="text-[11px] text-destructive mt-1">Hôtel obligatoire</p>
                    )}
                  </div>
                  <div>
                    <label className="text-xs font-semibold text-slate-500 block mb-1">Nombre de nuits</label>
                    <Input
                      className="h-9 text-sm border-slate-200 bg-white"
                      type="number"
                      min={0}
                      step={1}
                      placeholder="Ex. : 5"
                      value={hotelNuits}
                      onChange={(e) => setHotelNuits(e.target.value)}
                    />
                    <p className="text-[11px] text-slate-400 mt-1">Nuit de convalescence à l&apos;hôtel</p>
                  </div>
                </div>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
                <div>
                  <label className="text-xs font-semibold text-slate-500 block mb-1.5">Séjour total (nuits)</label>
                  <Input
                    className="h-9 text-sm border-slate-200 bg-slate-50 text-slate-800 font-semibold"
                    type="number"
                    min={0}
                    step={1}
                    readOnly
                    value={dureeSejourTotale}
                    title="Calculé automatiquement : nuits clinique + nuits hôtel"
                  />
                  <p className="text-[11px] text-slate-400 mt-1">Auto : nuits clinique + nuits hôtel</p>
                </div>
                <div>
                  <label className="text-xs font-semibold text-slate-500 block mb-1.5">Adultes accompagnants</label>
                  <Input
                    className="h-9 text-sm border-slate-200 bg-white"
                    type="number"
                    min={0}
                    step={1}
                    placeholder="0"
                    value={nbAdultes}
                    onChange={(e) => setNbAdultes(e.target.value)}
                  />
                  <p className="text-[11px] text-slate-400 mt-1">Sans la patiente — depuis le rapport.</p>
                </div>
                <div>
                  <label className="text-xs font-semibold text-slate-500 block mb-1.5">Nbr enfants (2 – 12 ans)</label>
                  <Input
                    className="h-9 text-sm border-slate-200 bg-white"
                    type="number"
                    min={0}
                    step={1}
                    placeholder="Ex. : 0"
                    value={nbEnfants}
                    onChange={(e) => setNbEnfants(e.target.value)}
                  />
                </div>
              </div>
              <div>
                <label className="text-xs font-semibold text-slate-500 block mb-1.5">Notes séjour</label>
                <Textarea
                  rows={3}
                  className="text-sm resize-none border-slate-200"
                  placeholder="Organisation du séjour, transport, accompagnement..."
                  value={notesSejour}
                  onChange={(e) => setNotesSejour(e.target.value)}
                />
              </div>

              {/* Offre : inclut / exclut (cases → PDF & éditeur) */}
              <div className="space-y-4 pt-2 border-t border-slate-100">
                <div>
                  <p
                    className="text-sm font-bold mb-2"
                    style={{ color: DEVIS_CHARTE.bronze }}
                  >
                    Votre devis inclut :
                  </p>
                  <div className="space-y-2 rounded-xl border border-slate-100 bg-white px-3 py-3">
                    {DEVIS_INCLUT_ITEMS.map((item) => {
                      const checked = inclutIds.includes(item.id)
                      if (item.id === 'drainage') {
                        return (
                          <div
                            key={item.id}
                            className="flex items-start gap-2.5 text-sm text-slate-700 leading-snug"
                          >
                            <Checkbox
                              className="mt-0.5"
                              checked={checked}
                              onCheckedChange={(v) =>
                                setInclutIds((prev) => toggleId(prev, item.id, v === true))
                              }
                            />
                            <div className="flex flex-wrap items-center gap-1.5 min-w-0">
                              <div className="inline-flex items-center rounded-md border border-slate-200 bg-slate-50 shrink-0">
                                <button
                                  type="button"
                                  className="h-7 w-7 inline-flex items-center justify-center text-slate-600 hover:bg-slate-100 disabled:opacity-40"
                                  disabled={drainageNb <= 0}
                                  aria-label="Diminuer le nombre de séances"
                                  onClick={() => setDrainageNb((n) => Math.max(0, n - 1))}
                                >
                                  <Minus className="h-3.5 w-3.5" />
                                </button>
                                <input
                                  type="number"
                                  min={0}
                                  step={1}
                                  className="h-7 w-10 border-x border-slate-200 bg-white text-center text-sm font-medium tabular-nums outline-none"
                                  value={drainageNb}
                                  onChange={(e) => {
                                    const n = Number.parseInt(e.target.value, 10)
                                    setDrainageNb(Number.isFinite(n) && n >= 0 ? n : 0)
                                  }}
                                  aria-label="Nombre de séances de drainage"
                                />
                                <button
                                  type="button"
                                  className="h-7 w-7 inline-flex items-center justify-center text-slate-600 hover:bg-slate-100"
                                  aria-label="Augmenter le nombre de séances"
                                  onClick={() => setDrainageNb((n) => n + 1)}
                                >
                                  <Plus className="h-3.5 w-3.5" />
                                </button>
                              </div>
                              <span>
                                {drainageNb > 1 ? 'Séances' : 'Séance'} de drainage lymphatique :
                                massages par un kinésithérapeute,
                              </span>
                            </div>
                          </div>
                        )
                      }
                      if (item.id === 'vetement_contention') {
                        return (
                          <div
                            key={item.id}
                            className="flex items-start gap-2.5 text-sm text-slate-700 leading-snug"
                          >
                            <Checkbox
                              className="mt-0.5"
                              checked={checked}
                              onCheckedChange={(v) =>
                                setInclutIds((prev) => toggleId(prev, item.id, v === true))
                              }
                            />
                            <div className="flex flex-wrap items-center gap-2 min-w-0 flex-1">
                              <span className="shrink-0">Vêtement de contention :</span>
                              <input
                                type="text"
                                value={contentionDetail}
                                onChange={(e) => setContentionDetail(e.target.value)}
                                placeholder="Préciser le vêtement…"
                                className="h-8 min-w-[10rem] flex-1 max-w-md rounded-md border border-slate-200 bg-white px-2.5 text-sm text-slate-800 outline-none focus:border-brand-400 focus:ring-1 focus:ring-brand-200"
                                aria-label="Préciser le vêtement de contention"
                              />
                            </div>
                          </div>
                        )
                      }
                      return (
                        <label
                          key={item.id}
                          className="flex items-start gap-2.5 text-sm text-slate-700 cursor-pointer leading-snug"
                        >
                          <Checkbox
                            className="mt-0.5"
                            checked={checked}
                            onCheckedChange={(v) =>
                              setInclutIds((prev) => toggleId(prev, item.id, v === true))
                            }
                          />
                          <span>{item.label}</span>
                        </label>
                      )
                    })}
                  </div>
                </div>
                <div>
                  <p
                    className="text-sm font-bold mb-2"
                    style={{ color: DEVIS_CHARTE.bronze }}
                  >
                    Notre forfait exclut :
                  </p>
                  <div className="space-y-2 rounded-xl border border-slate-100 bg-white px-3 py-3">
                    {DEVIS_EXCLUT_ITEMS.map((item) => {
                      const checked = exclutIds.includes(item.id)
                      return (
                        <label
                          key={item.id}
                          className="flex items-start gap-2.5 text-sm text-slate-700 cursor-pointer leading-snug"
                        >
                          <Checkbox
                            className="mt-0.5"
                            checked={checked}
                            onCheckedChange={(v) =>
                              setExclutIds((prev) => toggleId(prev, item.id, v === true))
                            }
                          />
                          <span>{item.label}</span>
                        </label>
                      )
                    })}
                  </div>
                </div>
              </div>
            </div>
          </div>
          </div>
        </div>

        {/* Footer avec actions */}
        <div className="shrink-0 border-t border-slate-200 px-4 sm:px-6 py-4 flex flex-col gap-2.5 bg-slate-50/60">
          {formError && (
            <p className="text-xs text-destructive flex items-center gap-1.5">
              <AlertCircle className="h-3.5 w-3.5 shrink-0" />
              {formError}
            </p>
          )}
          <div className="flex flex-col sm:flex-row gap-2.5">
          {readOnly ? (
            <>
              {onCreateVersion && (
                <Button
                  variant="brand"
                  className="flex-1 h-10 gap-2 font-semibold"
                  onClick={onCreateVersion}
                >
                  <Pencil className="h-4 w-4" />
                  {createVersionLabel}
                </Button>
              )}
              <Button
                variant="outline"
                className="sm:w-auto h-10 gap-2 border-slate-200 text-slate-700"
                onClick={onCustomize}
                disabled={actionLoading}
              >
                <FilePenLine className="h-4 w-4" />
                Lettre PDF
              </Button>
              {onWhatsApp && (
                <Button
                  type="button"
                  variant="outline"
                  className="sm:w-auto h-10 gap-2 border-emerald-200 text-emerald-800 hover:bg-emerald-50"
                  onClick={() => onWhatsApp()}
                  disabled={actionLoading || !hasPhone}
                  title={hasPhone ? 'Ouvrir WhatsApp avec le devis de cette patiente' : 'Ajoutez un numéro de téléphone dans la fiche'}
                >
                  <WhatsAppIcon className="h-4 w-4" />
                  WhatsApp
                </Button>
              )}
              <Button variant="ghost" className="sm:w-auto h-10 text-slate-500" onClick={onClose}>
                Fermer
              </Button>
            </>
          ) : (
            <>
          {canSend && (
          <Button
            variant="brand"
            className="flex-1 h-10 gap-2 font-semibold"
            onClick={() => {
              if (sent) return
              setConfirmSendOpen(true)
            }}
            disabled={actionLoading || sent}
          >
            {sent
              ? <><CheckCircle2 className="h-4 w-4" /> Devis envoyé !</>
              : <><Send className="h-4 w-4" /> Valider et envoyer au patient</>}
          </Button>
          )}
          {onWhatsApp && (
          <Button
            type="button"
            variant="outline"
            className="sm:w-auto h-10 gap-2 border-emerald-200 text-emerald-800 hover:bg-emerald-50"
            onClick={() => {
              if (whatsAppNeedsConfirm && sent) return
              if (!hasPhone) return
              if (whatsAppNeedsConfirm) setConfirmWhatsAppOpen(true)
              else onWhatsApp()
            }}
            disabled={actionLoading || (whatsAppNeedsConfirm && sent) || !hasPhone}
            title={hasPhone ? 'Ouvrir WhatsApp avec le devis de cette patiente' : 'Ajoutez un numéro de téléphone dans la fiche'}
          >
            <WhatsAppIcon className="h-4 w-4" />
            {whatsAppNeedsConfirm ? 'Envoyer par WhatsApp' : 'WhatsApp'}
          </Button>
          )}
          <Button
            variant="outline"
            className="sm:w-auto h-10 gap-2 border-slate-200 text-slate-700"
            onClick={onCustomize}
            disabled={actionLoading}
          >
            <FilePenLine className="h-4 w-4" />
            Personnaliser le devis
          </Button>
          <Button
            variant={canSend ? 'outline' : 'brand'}
            className="sm:w-auto h-10 gap-2 border-slate-200 min-w-[8.5rem]"
            onClick={onSaveDraft}
            disabled={actionLoading}
          >
            <Save className={`h-4 w-4 ${autoSaving ? 'animate-pulse text-brand-600' : savedDraft ? 'text-emerald-600' : 'text-slate-400'}`} />
            {canSend ? 'Brouillon' : 'Enregistrer'}
          </Button>
          {canDelete && (
            <Button
              variant="ghost"
              className="sm:w-auto h-10 gap-2 text-red-600 hover:text-red-700 hover:bg-red-50"
              onClick={onDelete}
              disabled={actionLoading}
            >
              <Trash2 className="h-4 w-4" />
              Supprimer
            </Button>
          )}
          <Button variant="ghost" className="sm:w-auto h-10 text-slate-500" onClick={onClose}>
            Annuler
          </Button>
            </>
          )}
          </div>
        </div>
      </div>

      <ConfirmDialog
        open={confirmSendOpen}
        onClose={() => !actionLoading && setConfirmSendOpen(false)}
        title="Envoyer ce devis au patient ?"
        description={`Le devis sera validé et transmis à ${patientName}. Cette action ne peut pas être annulée facilement.`}
        confirmLabel="Envoyer"
        cancelLabel="Annuler"
        confirmVariant="brand"
        loading={actionLoading}
        onConfirm={async () => {
          setConfirmSendOpen(false)
          onSend()
        }}
        icon={
          <div className="h-11 w-11 rounded-full bg-brand-50 border border-brand-100 flex items-center justify-center">
            <Send className="h-5 w-5 text-brand-700" />
          </div>
        }
      />

      <ConfirmDialog
        open={confirmWhatsAppOpen}
        onClose={() => !actionLoading && setConfirmWhatsAppOpen(false)}
        title="Envoyer ce devis par WhatsApp ?"
        description={`Le devis sera validé, puis WhatsApp s’ouvrira avec le numéro de ${patientName}, un message déjà écrit et le lien du PDF. Cliquez ensuite sur Envoyer dans WhatsApp.`}
        confirmLabel="Ouvrir WhatsApp"
        cancelLabel="Annuler"
        confirmVariant="brand"
        loading={actionLoading}
        onConfirm={async () => {
          setConfirmWhatsAppOpen(false)
          onWhatsApp?.()
        }}
        icon={
          <div className="h-11 w-11 rounded-full bg-emerald-50 border border-emerald-100 flex items-center justify-center">
            <WhatsAppIcon className="h-5 w-5 text-emerald-700" />
          </div>
        }
      />
    </div>
  )
}

/* ══════════════════════════════════════════════════
   PAGE PRINCIPALE
══════════════════════════════════════════════════ */
export default function DevisGestionnairePage() {
  const { id: patientIdFromUrl } = useParams<{ id?: string }>()
  const navigate = useNavigate()
  const location = useLocation()
  const [searchParams, setSearchParams] = useSearchParams()
  const currency: CurrencyUnit = 'TND'
  const [sectionOpens, setSectionOpens] = useState<Record<string, boolean>>({})
  const [highlightSectionId, setHighlightSectionId] = useState<string | null>(null)
  const scrollSectionRef = useRef<string | null>(null)

  const setSectionOpen = useCallback((key: string, open: boolean) => {
    setSectionOpens((prev) => ({ ...prev, [key]: open }))
  }, [])

  const scrollToDossierSection = useCallback((sectionId: string, openKey?: string) => {
    if (openKey) setSectionOpen(openKey, true)
    scrollSectionRef.current = sectionId
  }, [setSectionOpen])

  const sectionOpen = useCallback(
    (key: string, defaultOpen = false) => sectionOpens[key] ?? defaultOpen,
    [sectionOpens],
  )

  /* State global */
  const [patients, setPatients]           = useState<PatientListItem[]>([])
  const [abstentionPatients, setAbstentionPatients] = useState<PatientListItem[]>([])
  const [listLoading, setListLoading]     = useState(true)
  const [detailLoading, setDetailLoading] = useState(false)
  const [pageError, setPageError]         = useState<string | null>(null)
  const [modalError, setModalError]       = useState<string | null>(null)
  const [cliniqueNomInvalid, setCliniqueNomInvalid] = useState(false)
  const [hotelNomInvalid, setHotelNomInvalid] = useState(false)
  const [search, setSearch]               = useState('')
  const [devisFilter, setDevisFilter]     = useState<'all' | 'aucun' | 'brouillon' | 'envoye' | 'non_consulte' | 'consulte' | 'accepte' | 'refuse' | 'supprime' | 'abstention'>('all')
  const [page, setPage]                   = useState(1)
  const [view, setView]                   = useState<PageView>('list')
  const [selectedPatient, setSelectedPatient] = useState('')
  const [patientDetail, setPatientDetail] = useState<GestionnairePatientDetail | null>(null)
  const [editingIdentity, setEditingIdentity] = useState(false)
  const [editingFormulaire, setEditingFormulaire] = useState(false)
  const [ficheSaving, setFicheSaving] = useState(false)
  const [ficheError, setFicheError] = useState<string | null>(null)
  const [showModal, setShowModal]         = useState(false)
  const [tauxEur, setTauxEur]             = useState<TndEurRateResponse | null>(null)
  const [deletedDevis, setDeletedDevis]   = useState<Array<{
    id: string
    numeroDevis: string | null
    statut: string
    version: number
    total: number
    currency: string
    dateCreation: string
    deletedAt: string
    patient: { id: string; dossierNumber: string; fullName: string; email: string }
  }>>([])
  const [deletedLoading, setDeletedLoading] = useState(false)

  /* State devis form */
  const [lignes, setLignes]                   = useState<LigneDevisForm[]>(buildDefaultLignes())
  const [cliniqueChoice, setCliniqueChoice]   = useState('')
  const [cliniqueAutre, setCliniqueAutre]     = useState('')
  const [cliniqueNuits, setCliniqueNuits]     = useState('')
  const [hotelChoice, setHotelChoice]         = useState('')
  const [hotelAutre, setHotelAutre]           = useState('')
  const [hotelNuits, setHotelNuits]           = useState('')
  const [nbAdultes, setNbAdultes]             = useState('0')
  const [nbEnfants, setNbEnfants]             = useState('0')
  const [dureeSejourTotale, setDureeSejourTotale] = useState('')
  const [notesSejour, setNotesSejour]         = useState('')
  const [inclutIds, setInclutIds]             = useState<string[]>(() => defaultInclutIds())
  const [exclutIds, setExclutIds]             = useState<string[]>(() => defaultExclutIds())
  const [drainageNb, setDrainageNb]           = useState(2)
  const [contentionDetail, setContentionDetail] = useState('')
  const [isEditingExisting, setIsEditingExisting] = useState(false)
  const [sent, setSent]                       = useState(false)
  const [savedDraft, setSavedDraft]           = useState(false)
  const [autoSaving, setAutoSaving]           = useState(false)
  const [actionLoading, setActionLoading]     = useState(false)
  const [acceptDevisId, setAcceptDevisId]     = useState<string | null>(null)
  const [cancelAcceptDevisId, setCancelAcceptDevisId] = useState<string | null>(null)
  const [pendingDelete, setPendingDelete] = useState<
    | { kind: 'devis'; devisIds: string[] }
    | { kind: 'dossier'; patientId: string; patientName: string }
    | null
  >(null)
  const [deleteLoading, setDeleteLoading] = useState(false)
  const [deleteError, setDeleteError] = useState<string | null>(null)
  const [abstentionMsgOpen, setAbstentionMsgOpen] = useState(false)
  const [abstentionMsg, setAbstentionMsg] = useState(ABSTENTION_MESSAGE_FALLBACK)
  const [abstentionMsgSending, setAbstentionMsgSending] = useState(false)
  const [rappelOpen, setRappelOpen] = useState(false)
  const [rappelMsg, setRappelMsg] = useState(DEVIS_RAPPEL_MESSAGE_FALLBACK)
  const [rappelSending, setRappelSending] = useState(false)
  const [rappelError, setRappelError] = useState<string | null>(null)
  const [rappelTarget, setRappelTarget] = useState<{
    patientId: string
    patientName: string
    devisId: string
    numeroDevis?: string | null
    version?: number
  } | null>(null)
  const [majRapportOpen, setMajRapportOpen] = useState(false)
  const [majRapportMsg, setMajRapportMsg] = useState(DEMANDE_MAJ_RAPPORT_FALLBACK)
  const [majRapportChange, setMajRapportChange] = useState('')
  const [majRapportSending, setMajRapportSending] = useState(false)
  const [majRapportError, setMajRapportError] = useState<string | null>(null)
  const [deletePicker, setDeletePicker] = useState<{
    patientId: string
    patientName: string
    dossierNumber: string
    versions: Devis[]
    selectedIds: string[]
    loading: boolean
  } | null>(null)
  const [abstentionMsgError, setAbstentionMsgError] = useState<string | null>(null)
  const [abstentionDialog, setAbstentionDialog] = useState<'classer' | 'reouvrir' | null>(null)
  const [statusSaving, setStatusSaving] = useState(false)
  const [statusError, setStatusError] = useState<string | null>(null)

  const draftSaveTimerRef = useRef<ReturnType<typeof setTimeout>>()
  const draftSaveInFlightRef = useRef(false)
  const draftSavePendingRef = useRef(false)
  /** Une seule nouvelle version à l’ouverture « nouveau devis » ; les auto-saves suivants mettent à jour. */
  const createNewVersionOnceRef = useRef(false)
  const modalDevisIdRef = useRef<string | undefined>(undefined)
  /** Version source dont on reprend la lettre (customContent) à la 1ʳᵉ création. */
  const letterSourceDevisIdRef = useRef<string | undefined>(undefined)
  /** Notes séjour (cases cochées) à l’ouverture / dernier enregistrement : base du « delta » vers la lettre. */
  const modalBaselineNotesRef = useRef<string | null>(null)
  const modalRapportIdRef = useRef<string | null>(null)
  const persistDraftSilentRef = useRef<() => Promise<boolean>>(async () => false)
  const [modalReady, setModalReady] = useState(false)
  const [modalDevis, setModalDevis] = useState<Devis | null>(null)
  const [modalTitle, setModalTitle] = useState('Nouveau devis')
  const [modalHint, setModalHint] = useState<string | null>(null)
  const [tableReadOnly, setTableReadOnly] = useState(false)

  // Séjour total (nuits) = nuits clinique + nuits hôtel
  useEffect(() => {
    setDureeSejourTotale(joursSejourFromNuits(cliniqueNuits, hotelNuits))
  }, [cliniqueNuits, hotelNuits])

  const patientsFiltered = useMemo(() => {
    if (devisFilter === 'supprime') return []
    const q = search.trim().toLowerCase()
    const matchSearch = (p: PatientListItem) =>
      !q
      || p.user.fullName.toLowerCase().includes(q)
      || p.dossierNumber.toLowerCase().includes(q)

    if (devisFilter === 'abstention') {
      return abstentionPatients.filter(matchSearch)
    }

    const all = patients.filter((p) => STATUTS_DEVIS.includes(p.status))
    const bySearch = all.filter(matchSearch)
    const filtered =
      devisFilter === 'all'
        ? bySearch
        : bySearch.filter((p) => {
            if (devisFilter === 'non_consulte') return isDevisNonConsulte(p.devis)
            if (devisFilter === 'consulte') return isDevisConsulte(p.devis)
            const statut = primaryDevisStatut(p.devis)
            if (devisFilter === 'aucun') return isDevisNonTraiter(p.devis)
            return statut === devisFilter
          })

    /**
     * Tri Acceptés — même règle haut et bas :
     * décroissant (plus récent en premier), ex. nov → oct → sept.
     */
    const startOfToday = startOfTodayLocal()

    const passageTs = (p: (typeof filtered)[number]) => {
      const raw = passageDateRaw(p)?.value
      if (!raw) return null
      const d = passageDayLocal(raw)
      return d ? d.getTime() : null
    }
    const byPassageDesc = (a: (typeof filtered)[number], b: (typeof filtered)[number]) => {
      const ta = passageTs(a)
      const tb = passageTs(b)
      if (ta == null && tb == null) return +new Date(b.updatedAt) - +new Date(a.updatedAt)
      if (ta == null) return 1
      if (tb == null) return -1
      return tb - ta
    }

    if (devisFilter === 'accepte') {
      return [...filtered].sort((a, b) => {
        const ba = passageBucket(a, startOfToday)
        const bb = passageBucket(b, startOfToday)
        if (ba !== bb) return PASSAGE_BUCKET_ORDER[ba] - PASSAGE_BUCKET_ORDER[bb]
        if (ba === 'upcoming' || ba === 'past') return byPassageDesc(a, b)
        return +new Date(b.updatedAt) - +new Date(a.updatedAt)
      })
    }

    /** Tous / autres filtres : date de création du devis principal (affichée à droite), plus récent en haut. */
    const devisCreationTs = (p: (typeof filtered)[number]) => {
      const d = primaryDevisOf(p.devis) ?? p.devis[0]
      if (!d?.dateCreation) return null
      const t = +new Date(d.dateCreation)
      return Number.isNaN(t) ? null : t
    }
    return [...filtered].sort((a, b) => {
      const ta = devisCreationTs(a)
      const tb = devisCreationTs(b)
      if (ta == null && tb == null) return +new Date(b.updatedAt) - +new Date(a.updatedAt)
      if (ta == null) return 1
      if (tb == null) return -1
      return tb - ta
    })
  }, [patients, abstentionPatients, search, devisFilter])

  const deletedFiltered = useMemo(() => {
    const q = search.trim().toLowerCase()
    if (!q) return deletedDevis
    return deletedDevis.filter((d) =>
      d.patient.fullName.toLowerCase().includes(q)
      || d.patient.dossierNumber.toLowerCase().includes(q)
      || (d.numeroDevis ?? '').toLowerCase().includes(q),
    )
  }, [deletedDevis, search])

  const loadDeletedDevis = useCallback(async () => {
    setDeletedLoading(true)
    try {
      const r = await gestionnaireApi.getDeletedDevis()
      setDeletedDevis(r.devis)
    } catch {
      setDeletedDevis([])
    } finally {
      setDeletedLoading(false)
    }
  }, [])

  useEffect(() => {
    void loadDeletedDevis()
  }, [loadDeletedDevis])

  useEffect(() => {
    setPage(1)
  }, [search, devisFilter])

  const accepteCounts = useMemo(() => {
    if (devisFilter !== 'accepte') return { upcoming: 0, past: 0, undated: 0 }
    const today = startOfTodayLocal()
    let upcoming = 0
    let past = 0
    let undated = 0
    for (const p of patientsFiltered) {
      const b = passageBucket(p, today)
      if (b === 'upcoming') upcoming += 1
      else if (b === 'past') past += 1
      else undated += 1
    }
    return { upcoming, past, undated }
  }, [patientsFiltered, devisFilter])

  const { slice: pagePatients, totalPages: patientTotalPages, page: patientSafePage, total: patientListTotal } = useMemo(
    () => paginateSlice(patientsFiltered, page, LIST_PAGE_SIZE),
    [patientsFiltered, page],
  )

  const { slice: pageDeleted, totalPages: deletedTotalPages, page: deletedSafePage, total: deletedListTotal } = useMemo(
    () => paginateSlice(deletedFiltered, page, LIST_PAGE_SIZE),
    [deletedFiltered, page],
  )

  const totalPages = devisFilter === 'supprime' ? deletedTotalPages : patientTotalPages
  const safePage = devisFilter === 'supprime' ? deletedSafePage : patientSafePage
  const listTotal = devisFilter === 'supprime' ? deletedListTotal : patientListTotal

  const loadTauxEur = useCallback(async () => {
    try {
      const r = await gestionnaireApi.getTauxEur()
      setTauxEur(r)
    } catch {
      setTauxEur(null)
    }
  }, [])

  useEffect(() => {
    void loadTauxEur()
  }, [loadTauxEur])

  const loadPatients = useCallback(async (opts?: { silent?: boolean; useCache?: boolean }) => {
    const key = queryKeys.gestionnairePatients()
    const force = !opts?.useCache
    if (!opts?.silent) {
      if (opts?.useCache && hasCachedData(key)) setListLoading(false)
      else setListLoading(true)
    }
    setPageError(null)
    try {
      const [r, abs] = await Promise.all([
        cachedFetch(key, () => gestionnaireApi.getPatients(), { force }),
        gestionnaireApi.getPatients({ status: 'abstention' }),
      ])
      setPatients(r.patients)
      setAbstentionPatients(abs.patients)
    } catch (e) {
      setPageError(e instanceof Error ? e.message : 'Impossible de charger.')
    } finally {
      if (!opts?.silent) setListLoading(false)
    }
  }, [])

  const loadPatientDetail = useCallback(async (id: string) => {
    if (!id) return null
    setDetailLoading(true); setPageError(null)
    try {
      const r = await gestionnaireApi.getPatient(id)
      setPatientDetail(r.patient)
      return r.patient
    } catch (e) {
      setPatientDetail(null)
      setPageError(e instanceof Error ? e.message : 'Erreur.')
      return null
    } finally {
      setDetailLoading(false)
    }
  }, [])

  useEffect(() => { void loadPatients({ useCache: true }) }, [loadPatients])

  useEffect(() => {
    if (patientIdFromUrl) {
      setSelectedPatient(patientIdFromUrl)
      setView('detail')
      return
    }
    // Retour liste (sidebar / URL / Retour) — toujours resynchroniser
    setView('list')
    setSelectedPatient('')
    setPatientDetail(null)
    setEditingIdentity(false)
    setEditingFormulaire(false)
    setFicheError(null)
    setShowModal(false)
    setIsEditingExisting(false)
    setModalDevis(null)
    setTableReadOnly(false)
    createNewVersionOnceRef.current = false
    modalDevisIdRef.current = undefined
    letterSourceDevisIdRef.current = undefined
    modalRapportIdRef.current = null
    setSent(false)
    setSavedDraft(false)
    // location.key : reclic sidebar sur /devis alors qu’un dossier est ouvert
  }, [patientIdFromUrl, location.key])

  const openDetail = (id: string) => {
    setSelectedPatient(id)
    setView('detail')
    setIsEditingExisting(false)
    setSent(false)
    setSavedDraft(false)
    setEditingIdentity(false)
    setEditingFormulaire(false)
    setFicheError(null)
    navigate(`/gestionnaire/devis/${id}`)
  }

  const goBackToList = () => {
    setView('list')
    setSelectedPatient('')
      setPatientDetail(null)
    setShowModal(false)
    setEditingIdentity(false)
    setEditingFormulaire(false)
    setFicheError(null)
    navigate('/gestionnaire/devis')
  }

  const openPatientChat = (patientId: string) => {
    navigate(
      `/gestionnaire/chat?patientId=${encodeURIComponent(patientId)}&channel=patient`,
    )
  }

  useEffect(() => {
    if (view === 'detail' && selectedPatient) void loadPatientDetail(selectedPatient)
  }, [view, selectedPatient, loadPatientDetail])

  useEffect(() => {
    setSectionOpens({})
    setHighlightSectionId(null)
    scrollSectionRef.current = null
  }, [selectedPatient])

  useEffect(() => {
    const sectionId = scrollSectionRef.current
    if (!sectionId || detailLoading || view !== 'detail') return
    const timer = window.setTimeout(() => {
      document.getElementById(sectionId)?.scrollIntoView({ behavior: 'smooth', block: 'start' })
      scrollSectionRef.current = null
    }, 120)
    return () => window.clearTimeout(timer)
  }, [detailLoading, view, sectionOpens, patientDetail])

  useEffect(() => {
    const section = searchParams.get('section')
    if (!section || view !== 'detail' || !selectedPatient || detailLoading) return
    if (section === 'logistique') {
      setSectionOpen('logistique', true)
      scrollToDossierSection('dossier-logistique')
      setHighlightSectionId('dossier-logistique')
      window.setTimeout(() => setHighlightSectionId(null), 3500)
    } else if (section === 'planning') {
      setSectionOpen('planning', true)
      scrollToDossierSection('dossier-planning')
    }
    const next = new URLSearchParams(searchParams)
    next.delete('section')
    setSearchParams(next, { replace: true })
  }, [
    detailLoading,
    scrollToDossierSection,
    searchParams,
    selectedPatient,
    setSearchParams,
    setSectionOpen,
    view,
  ])

  useEffect(() => {
    if (searchParams.get('saisie') !== '1') return
    if (view !== 'detail' || !selectedPatient || detailLoading || !patientDetail) return
    if (patientDetail.id !== selectedPatient) return
    if (!patientDetail.formulaires?.length) {
      setFicheError(null)
      setEditingIdentity(false)
      setEditingFormulaire(true)
      setSectionOpen('formulaire', true)
      scrollToDossierSection('dossier-formulaire')
    }
    const next = new URLSearchParams(searchParams)
    next.delete('saisie')
    setSearchParams(next, { replace: true })
  }, [
    detailLoading,
    patientDetail,
    scrollToDossierSection,
    searchParams,
    selectedPatient,
    setSearchParams,
    setSectionOpen,
    view,
  ])

  const existingDevis: Devis | null = useMemo(() => {
    const list = [...(patientDetail?.devis ?? [])]
    const editable = list.filter(
      (d) => d.statut === 'brouillon' || d.statut === 'envoye' || d.statut === 'accepte',
    )
    if (editable.length === 0) return null
    // Toujours la dernière version remplie (pas la première / un vieux brouillon).
    return editable.sort(
      (a, b) =>
        b.version - a.version ||
        +new Date(b.dateCreation) - +new Date(a.dateCreation),
    )[0]!
  }, [patientDetail])

  const devisVersions = useMemo(() => {
    const list = [...(patientDetail?.devis ?? [])]
    return list.sort((a, b) => b.version - a.version)
  }, [patientDetail])

  const rapportsList = patientDetail?.rapports ?? []
  /** Liste active OU détail API (ex. abstention hors liste devis). */
  const patientRow: PatientListItem | GestionnairePatientDetail | null = useMemo(() => {
    const fromList = patients.find((p) => p.id === selectedPatient)
    if (fromList) return fromList
    if (patientDetail && (!selectedPatient || patientDetail.id === selectedPatient)) {
      return patientDetail
    }
    return null
  }, [patients, selectedPatient, patientDetail])

  useEffect(() => {
    setStatusError(null)
    setAbstentionDialog(null)
  }, [selectedPatient])

  const applyLocalPatientStatus = (status: string, extra?: { statusBeforeAbstention?: string | null }) => {
    if (!selectedPatient) return
    const patch = { status, ...extra }
    setPatients((prev) =>
      prev.map((p) => (p.id === selectedPatient ? { ...p, ...patch } : p)),
    )
    setPatientDetail((prev) =>
      prev && prev.id === selectedPatient ? { ...prev, ...patch } : prev,
    )
    if (status === 'abstention') {
      setAbstentionPatients((prev) => {
        const fromList = patients.find((p) => p.id === selectedPatient)
        const fromDetail = patientDetail && patientDetail.id === selectedPatient
          ? (patientDetail as unknown as PatientListItem)
          : null
        const base = fromList ?? fromDetail
        if (!base) return prev
        const next = { ...base, ...patch }
        if (prev.some((p) => p.id === selectedPatient)) {
          return prev.map((p) => (p.id === selectedPatient ? { ...p, ...patch } : p))
        }
        return [next, ...prev]
      })
    } else {
      setAbstentionPatients((prev) => prev.filter((p) => p.id !== selectedPatient))
    }
  }

  const handleConfirmAbstention = async () => {
    if (!selectedPatient || !patientRow) return
    const nextStatus = abstentionDialog === 'reouvrir' ? reopenStatusFor(patientRow) : 'abstention'
    setStatusSaving(true)
    setStatusError(null)
    try {
      await gestionnaireApi.updatePatientStatus(selectedPatient, nextStatus)
      if (abstentionDialog === 'classer') {
        applyLocalPatientStatus('abstention', { statusBeforeAbstention: patientRow.status })
        setAbstentionDialog(null)
        toast({ title: 'Dossier classé en abstention', variant: 'success' })
        openAbstentionMessage()
      } else {
        applyLocalPatientStatus(nextStatus, { statusBeforeAbstention: null })
        setAbstentionDialog(null)
        toast({ title: 'Dossier réouvert', variant: 'success' })
      }
    } catch (e) {
      setStatusError(e instanceof Error ? e.message : 'Impossible de mettre à jour le statut.')
    } finally {
      setStatusSaving(false)
    }
  }

  const applyFichePatient = (updated: GestionnairePatientDetail) => {
    setPatientDetail(updated)
    setPatients((prev) =>
      prev.map((p) =>
        p.id === updated.id
          ? {
              ...p,
              phone: updated.phone,
              ville: updated.ville,
              pays: updated.pays,
              nationalite: updated.nationalite,
              sourceContact: updated.sourceContact,
              status: updated.status,
              user: { ...p.user, ...updated.user },
            }
          : p,
      ),
    )
  }

  const handleSaveIdentity = async (values: {
    fullName: string
    email: string
    phone: string
    ville: string
    pays: string
    nationalite: string
    sourceContact: string
  }) => {
    if (!selectedPatient) return
    setFicheSaving(true)
    setFicheError(null)
    try {
      const r = await gestionnaireApi.updatePatientFiche(selectedPatient, {
        identity: {
          fullName: values.fullName.trim(),
          email: values.email.trim(),
          phone: values.phone.trim() || null,
          ville: values.ville.trim() || null,
          pays: values.pays.trim() || null,
          nationalite: values.nationalite.trim() || null,
          sourceContact: values.sourceContact.trim() || null,
        },
      })
      applyFichePatient(r.patient)
      setEditingIdentity(false)
      feedbackSuccess('Identité mise à jour')
    } catch (e) {
      setFicheError(e instanceof Error ? e.message : 'Impossible d’enregistrer l’identité.')
    } finally {
      setFicheSaving(false)
    }
  }

  const handleSaveFormulaire = async (payload: Record<string, unknown>) => {
    if (!selectedPatient) return
    setFicheSaving(true)
    setFicheError(null)
    try {
      const r = await gestionnaireApi.updatePatientFiche(selectedPatient, {
        formulairePayload: payload,
      })
      applyFichePatient(r.patient)
      setEditingFormulaire(false)
      feedbackSuccess('Formulaire mis à jour')
    } catch (e) {
      setFicheError(e instanceof Error ? e.message : 'Impossible d’enregistrer le formulaire.')
    } finally {
      setFicheSaving(false)
    }
  }

  const handleAddFormulaireFiles = async (
    currentPayload: Record<string, unknown>,
    kind: 'photos' | 'documents',
    files: Array<{ url: string; name: string }>,
  ) => {
    if (!selectedPatient) return
    const key = kind === 'photos' ? 'photos' : 'documentsPDF'
    const existing = Array.isArray(currentPayload[key]) ? (currentPayload[key] as unknown[]) : []
    const r = await gestionnaireApi.updatePatientFiche(selectedPatient, {
      formulairePayload: { ...currentPayload, [key]: [...existing, ...files.map((f) => f.url)] },
    })
    applyFichePatient(r.patient)
    feedbackSuccess(kind === 'photos' ? 'Photos ajoutées' : 'Documents ajoutés')
  }

  const handleRemoveFormulaireFile = async (
    currentPayload: Record<string, unknown>,
    kind: 'photos' | 'documents',
    fileRaw: string,
  ) => {
    if (!selectedPatient) return
    const key = kind === 'photos' ? 'photos' : 'documentsPDF'
    const existing = Array.isArray(currentPayload[key]) ? (currentPayload[key] as unknown[]) : []
    const next = removeFormulaireFileEntry(existing, fileRaw)
    const r = await gestionnaireApi.updatePatientFiche(selectedPatient, {
      formulairePayload: { ...currentPayload, [key]: next },
    })
    applyFichePatient(r.patient)
    feedbackSuccess(kind === 'photos' ? 'Photo supprimée' : 'Document supprimé')
  }

  const pickEditableDevis = (list: Devis[] | null | undefined): Devis | null => {
    const editable = [...(list ?? [])].filter(
      (d) => d.statut === 'brouillon' || d.statut === 'envoye' || d.statut === 'accepte',
    )
    if (editable.length === 0) return null
    return editable.sort(
      (a, b) =>
        b.version - a.version ||
        +new Date(b.dateCreation) - +new Date(a.dateCreation),
    )[0]!
  }

  const total = lignes.reduce((s, l) => s + l.quantite * l.prixUnitaire, 0)

  const openDevisTable = async (
    intent: 'create' | 'edit-draft' | 'view' | 'new-version',
    target?: Devis | null,
  ) => {
    let detail = patientDetail
    if (selectedPatient && intent !== 'create') {
      const fresh = await loadPatientDetail(selectedPatient)
      if (fresh) detail = fresh
    }
    const freshExisting = pickEditableDevis(detail?.devis)
    const status = patientRow?.status ?? patientDetail?.status
    if (intent !== 'view' && (!status || !canPatientHaveDevis(status))) {
      setPageError(
        'Impossible de créer un devis : le rapport médical du médecin doit d’abord être généré (statut « rapport généré » ou suivant).',
      )
      return
    }
    const formPayload = (patientDetail?.formulaires?.[0]?.payload ?? {}) as Record<string, unknown>
    const rap = patientDetail?.rapports?.[0] ?? rapportsList[0]
    const fromRapport = devisSejourDefaultsFromRapport(rap, formPayload)
    const qteAccomp = totalAccompagnantsQty(
      fromRapport.nbAdultes,
      fromRapport.nbEnfants,
      formPayload,
    )
    const qteHotelRaw = Number(fromRapport.hotelNuits)
    const qteHotel = Number.isFinite(qteHotelRaw) ? Math.max(0, Math.floor(qteHotelRaw)) : null
    const qteDrainage = drainageQtyFromRapport(rap)
    const fp = rap?.forfaitPropose ?? rapportsList[0]?.forfaitPropose
    const honoraires =
      typeof fp === 'number' && Number.isFinite(fp) && fp > 0 ? fp : undefined
    const rapNum = rap ? rapportNumero(rapportsList, rap.id) : null
    const rapportOpts = {
      honorairesChirCliniquePu: honoraires,
      qteSuppCliniqueAccomp: qteAccomp,
      qteHotelNuits: qteHotel,
      qteDrainage,
    }

    const source = intent === 'create'
      ? null
      : (target
        ? (detail?.devis?.find((d) => d.id === target.id) ?? target)
        : freshExisting)
    const effectiveIntent =
      intent === 'view' && source?.statut === 'brouillon' ? 'edit-draft' : intent
    setTableReadOnly(effectiveIntent === 'view')

    if (source && effectiveIntent !== 'create') {
      const baseLignes = source.lignes.map((l) => ({
          description: l.description,
          quantite: l.quantite,
        prixUnitaire: normalizeTndDinars(l.prixUnitaire),
      }))
      setLignes(baseLignes)
      const p = parseSejourMeta(source.notesSejour ?? source.planningMedical ?? '')
      const clinique = resolveCliniqueFromNom(p.cliniqueNom)
      const hotel = resolveHotelFromNom(p.hotelNom)
      setCliniqueChoice(clinique.choice)
      setCliniqueAutre(clinique.autre)
      setCliniqueNuits(p.cliniqueNuits !== '' ? p.cliniqueNuits : fromRapport.cliniqueNuits)
      setHotelChoice(hotel.choice)
      setHotelAutre(hotel.autre)
      setHotelNuits(p.hotelNuits !== '' ? p.hotelNuits : fromRapport.hotelNuits)
      setNbAdultes(p.nbAdultes !== '' ? p.nbAdultes : fromRapport.nbAdultes)
      setNbEnfants(p.nbEnfants !== '' ? p.nbEnfants : fromRapport.nbEnfants)
      setDureeSejourTotale(p.dureeSejourTotale !== '' ? p.dureeSejourTotale : fromRapport.dureeSejourTotale)
      setNotesSejour(p.noteSejour)
      modalBaselineNotesRef.current = source.notesSejour ?? ''
      setInclutIds(p.inclutIds ?? defaultInclutIds())
      setExclutIds(p.exclutIds ?? defaultExclutIds())
      setDrainageNb(p.drainageNb ?? defaultDrainageNbFromRapport(rap))
      setContentionDetail(p.contentionDetail ?? '')
      const sourceRapNum = rapportNumero(rapportsList, source.rapportId)
      if (effectiveIntent === 'edit-draft') {
        setIsEditingExisting(true)
        setModalDevis(source)
        createNewVersionOnceRef.current = false
        modalDevisIdRef.current = source.id
        letterSourceDevisIdRef.current = undefined
        modalRapportIdRef.current = source.rapportId ?? null
        setModalTitle('Modifier le devis')
        setModalHint(
          sourceRapNum
            ? `Version ${source.version} · rapport R${sourceRapNum} · même numéro MC`
            : `Version ${source.version} · même numéro MC`,
        )
      } else if (effectiveIntent === 'view') {
        setIsEditingExisting(false)
        setModalDevis(source)
        createNewVersionOnceRef.current = false
        modalDevisIdRef.current = source.id
        letterSourceDevisIdRef.current = undefined
        modalRapportIdRef.current = source.rapportId ?? null
        setModalTitle(formatDevisTitle(source, patientRow?.dossierNumber ?? detail?.dossierNumber) || 'Devis envoyé')
        setModalHint(
          sourceRapNum
            ? `Lecture · version ${source.version} · rapport R${sourceRapNum}. Pour changer : Nouvelle version.`
            : `Lecture · version ${source.version}. Pour changer : Nouvelle version.`,
        )
      } else {
        const nextVer = Math.max(source.version, ...devisVersions.map((d) => d.version)) + 1
        const mcRef = getDevisDisplayNumber(source, patientRow?.dossierNumber ?? detail?.dossierNumber)
        const nextRef = mcRef ? formatMcReferenceWithVersion(mcRef, nextVer) : null
        setIsEditingExisting(false)
        setModalDevis(null)
        createNewVersionOnceRef.current = true
        modalDevisIdRef.current = undefined
        // Reprendre la lettre corrigée de la version envoyée / ouverte.
        letterSourceDevisIdRef.current = source.id
        modalRapportIdRef.current = source.rapportId ?? rap?.id ?? null
        setModalTitle(nextRef ? `Nouvelle version ${nextRef}` : 'Nouvelle version du devis')
        setModalHint(
          `Le devis déjà envoyé est conservé. Cette copie créera la version ${nextVer}${nextRef ? ` (${nextRef})` : ''} avec le même numéro MC, en reprenant les corrections de texte.`,
        )
      }
    } else {
      const template = freshExisting ?? existingDevis
      if (template) {
        const baseLignes = template.lignes.map((l) => ({
          description: l.description,
          quantite: l.quantite,
          prixUnitaire: normalizeTndDinars(l.prixUnitaire),
        }))
        setLignes(applyRapportToExistingLignes(baseLignes, rapportOpts))
        const p = parseSejourMeta(template.notesSejour ?? template.planningMedical ?? '')
        const clinique = resolveCliniqueFromNom(p.cliniqueNom)
        const hotel = resolveHotelFromNom(p.hotelNom)
        setCliniqueChoice(clinique.choice)
        setCliniqueAutre(clinique.autre)
        setHotelChoice(hotel.choice)
        setHotelAutre(hotel.autre)
        setNotesSejour(p.noteSejour)
        setInclutIds(p.inclutIds ?? defaultInclutIds())
        setExclutIds(p.exclutIds ?? defaultExclutIds())
        setContentionDetail(p.contentionDetail ?? '')
      } else {
    setLignes(
          buildDefaultLignes({
            honorairesChirCliniquePu: honoraires,
            qteSuppCliniqueAccomp: qteAccomp,
            qteHotelNuits: qteHotel ?? undefined,
            qteDrainage: qteDrainage ?? undefined,
          }),
        )
        setCliniqueChoice(''); setCliniqueAutre('')
        setHotelChoice(''); setHotelAutre('')
    setNotesSejour('')
        setInclutIds(defaultInclutIds())
        setExclutIds(defaultExclutIds())
        setContentionDetail('')
      }
      setCliniqueNuits(fromRapport.cliniqueNuits)
      setHotelNuits(fromRapport.hotelNuits)
      setNbAdultes(fromRapport.nbAdultes)
      setNbEnfants(fromRapport.nbEnfants)
      setDureeSejourTotale(fromRapport.dureeSejourTotale)
      setDrainageNb(defaultDrainageNbFromRapport(rap))
      setTableReadOnly(false)
      setIsEditingExisting(false)
      setModalDevis(null)
      createNewVersionOnceRef.current = devisVersions.length > 0
      modalDevisIdRef.current = undefined
      // S’il existe déjà une version avec lettre, la reprendre plutôt que repartir de zéro.
      const letterSource =
        template
        ?? [...devisVersions]
          .filter((d) => Boolean(d.customContent?.trim()))
          .sort((a, b) => b.version - a.version)[0]
        ?? null
      letterSourceDevisIdRef.current = letterSource?.id
      modalRapportIdRef.current = rap?.id ?? null
      setModalTitle(rapNum ? `Nouveau devis · Rapport R${rapNum}` : 'Nouveau devis')
      setModalHint(
        rapNum
          ? `Prérempli depuis le rapport R${rapNum} (forfait, nuits, drainage). Les devis précédents restent inchangés.`
          : 'Prérempli depuis le rapport médical.',
      )
    }
    if (!(source && effectiveIntent !== 'create')) modalBaselineNotesRef.current = null
    setSent(false); setSavedDraft(false)
    setModalError(null)
    setCliniqueNomInvalid(false)
    setHotelNomInvalid(false)
    setShowModal(true)
  }

  const buildPayload = () => {
    const ls = lignes
      .filter((l) => l.description.trim().length > 0)
      .map((l) => {
        const quantite = Math.max(0, Math.round(l.quantite))
        return {
          description: l.description.trim(),
          quantite,
          prixUnitaire: l.prixUnitaire,
          total: quantite * l.prixUnitaire,
        }
      })
    const latestRapportId = (patientDetail?.rapports?.[0] ?? rapportsList[0])?.id ?? null
    return {
      dateValidite: new Date(Date.now() + 90 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10),
      lignes: ls, total: ls.reduce((s, x) => s + x.total, 0),
      planningMedical: null,
      notesSejour:
        buildSejourNotes({
          cliniqueNom: cliniqueNomFromChoice(cliniqueChoice, cliniqueAutre),
          cliniqueNuits,
          hotelNom: hotelNomFromChoice(hotelChoice, hotelAutre),
          hotelNuits,
          nbAdultes,
          nbEnfants,
          dureeSejourTotale,
          noteSejour: notesSejour,
          inclutIds,
          exclutIds,
          drainageNb,
          contentionDetail,
        }) || null,
      currency,
      // Nouvelle fiche : 1er save = nouvelle version ; les suivants mettent à jour ce brouillon
      nouvelleVersion: !modalDevisIdRef.current && createNewVersionOnceRef.current && devisVersions.length > 0,
      // Brouillon en cours, sinon version source pour hériter de la lettre personnalisée.
      devisId: modalDevisIdRef.current ?? letterSourceDevisIdRef.current,
      rapportId: modalRapportIdRef.current ?? latestRapportId,
    }
  }

  const validateSejourNoms = (): boolean => {
    const cliniqueOk = cliniqueNomFromChoice(cliniqueChoice, cliniqueAutre).trim().length > 0
    const hotelOk = hotelNomFromChoice(hotelChoice, hotelAutre).trim().length > 0
    setCliniqueNomInvalid(!cliniqueOk)
    setHotelNomInvalid(!hotelOk)
    if (!cliniqueOk || !hotelOk) {
      const missing = [
        !cliniqueOk ? 'nom de la clinique' : null,
        !hotelOk ? "nom de l'hôtel" : null,
      ].filter(Boolean)
      setModalError(`Champ(s) obligatoire(s) : ${missing.join(' et ')}.`)
      return false
    }
    setModalError(null)
    return true
  }

  /** Persiste le brouillon (manuel ou auto). Silent = pas de validation noms / pas de reload complet. */
  const persistDraft = useCallback(async (opts?: {
    silent?: boolean
    requireNoms?: boolean
  }): Promise<boolean> => {
    if (tableReadOnly) return false
    const silent = opts?.silent ?? false
    const requireNoms = opts?.requireNoms ?? !silent
    if (!selectedPatient) return false
    const status = patientRow?.status ?? patientDetail?.status
    if (!status || !canPatientHaveDevis(status)) {
      if (!silent) {
        setModalError(
          'Impossible d’enregistrer : le rapport médical du médecin doit d’abord être généré.',
        )
      }
      return false
    }
    if (requireNoms && !validateSejourNoms()) return false

    const payload = buildPayload()
    if (payload.lignes.length === 0) {
      if (!silent) setModalError('Ajoutez au moins une prestation avec une désignation.')
      return false
    }

    if (draftSaveInFlightRef.current) {
      if (silent) draftSavePendingRef.current = true
      return false
    }
    draftSaveInFlightRef.current = true
    if (silent) setAutoSaving(true)
    else {
      setActionLoading(true)
      setModalError(null)
      setPageError(null)
    }

    try {
      const r = await gestionnaireApi.upsertDevisDraft(selectedPatient, payload)
      let savedDevis = r.devis
      // Auto-save : lignes + cases seulement. Reconstruire la lettre HTML ici
      // bloque Chrome (« Page ne répondant pas ») après le tableau budget.
      // Merge lettre : bouton Brouillon / Envoyer / Personnaliser.
      if (!silent) {
        const letterSourceId = letterSourceDevisIdRef.current
        const existingContent =
          r.devis.customContent
          ?? patientDetail?.devis?.find((d) => d.id === r.devis.id)?.customContent
          ?? (letterSourceId
            ? patientDetail?.devis?.find((d) => d.id === letterSourceId)?.customContent
            : null)
          ?? null
        const detail = patientDetail?.id === selectedPatient
          ? patientDetail
          : (await gestionnaireApi.getPatient(selectedPatient)).patient
        const devisForSync: Devis = {
          ...r.devis,
          lignes: payload.lignes,
          total: payload.total,
          notesSejour: payload.notesSejour,
          currency: payload.currency,
          dateValidite: payload.dateValidite,
          planningMedical: payload.planningMedical,
          customContent: existingContent,
        }
        const letterCtx = letterContextFromGestionnairePatient(
          {
            ...detail,
            devis: detail.devis?.some((d) => d.id === r.devis.id)
              ? detail.devis.map((d) => (d.id === r.devis.id ? devisForSync : d))
              : [...(detail.devis ?? []), devisForSync],
          },
          devisForSync,
        )
        const alreadyPersonalized = hasPersonalizedDevisLetter(existingContent)
        const contentToPersist = mergeDevisCustomContentOnModalSave({
          customContent: existingContent,
          devis: devisForSync,
          letterContext: letterCtx,
          tndPerEur: tauxEur?.tndPerEur ?? DEFAULT_TND_PER_EUR,
          syncOfferTotalFromLignes: true,
          syncOfferTitleFromDevis: false,
          // Après perso éditeur : ne pas réécraser inclut/exclut depuis les cases,
          // mais appliquer les cases ajoutées / retirées depuis l’ouverture du modal.
          syncInclutExclut: !alreadyPersonalized,
          previousNotesSejour: alreadyPersonalized ? modalBaselineNotesRef.current : undefined,
          preserveLegacyManualOfferTotal: false,
        })
        await gestionnaireApi.saveDevisCustomContent(r.devis.id, contentToPersist)
        savedDevis = { ...r.devis, customContent: contentToPersist }
        // Les cases du modal sont désormais dans la lettre : nouvelle base du delta.
        modalBaselineNotesRef.current = payload.notesSejour ?? ''
      }

      createNewVersionOnceRef.current = false
      modalDevisIdRef.current = savedDevis.id
      letterSourceDevisIdRef.current = undefined
      if (savedDevis.rapportId) modalRapportIdRef.current = savedDevis.rapportId
      if (!silent) {
        setPatientDetail((prev) => {
          if (!prev || prev.id !== selectedPatient) return prev
          const rest = (prev.devis ?? []).filter((d) => d.id !== savedDevis.id)
          return { ...prev, devis: [savedDevis, ...rest] }
        })
        setIsEditingExisting(true)
        setModalDevis(savedDevis)
        setSavedDraft(true)
        window.setTimeout(() => setSavedDraft(false), 2200)
        await loadPatientDetail(selectedPatient)
        await loadPatients()
      } else {
        setSavedDraft(true)
      }
      return true
    } catch (e) {
      if (!silent) setModalError(apiErrorMessage(e))
      else console.error('[devis] auto-save échoué', e)
      return false
    } finally {
      draftSaveInFlightRef.current = false
      if (silent) setAutoSaving(false)
      else setActionLoading(false)
      if (silent && draftSavePendingRef.current) {
        draftSavePendingRef.current = false
        window.setTimeout(() => { void persistDraftSilentRef.current() }, 200)
      }
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps -- buildPayload/validate lisent l’état courant
  }, [
    selectedPatient,
    patientRow?.status,
    patientDetail,
    tauxEur?.tndPerEur,
    loadPatientDetail,
    loadPatients,
    lignes,
    cliniqueChoice,
    cliniqueAutre,
    cliniqueNuits,
    hotelChoice,
    hotelAutre,
    hotelNuits,
    nbAdultes,
    nbEnfants,
    dureeSejourTotale,
    notesSejour,
    inclutIds,
    exclutIds,
    drainageNb,
    contentionDetail,
    currency,
    tableReadOnly,
  ])

  persistDraftSilentRef.current = () => persistDraft({ silent: true, requireNoms: false })

  const draftFormSnapshot = useMemo(
    () =>
      JSON.stringify({
        lignes,
        cliniqueChoice,
        cliniqueAutre,
        cliniqueNuits,
        hotelChoice,
        hotelAutre,
        hotelNuits,
        nbAdultes,
        nbEnfants,
        dureeSejourTotale,
        notesSejour,
        inclutIds,
        exclutIds,
        drainageNb,
        contentionDetail,
      }),
    [
      lignes,
      cliniqueChoice,
      cliniqueAutre,
      cliniqueNuits,
      hotelChoice,
      hotelAutre,
      hotelNuits,
      nbAdultes,
      nbEnfants,
      dureeSejourTotale,
      notesSejour,
      inclutIds,
      exclutIds,
      drainageNb,
      contentionDetail,
    ],
  )

  // Après ouverture du modal : ignorer le premier snapshot (hydratation), puis auto-save
  useEffect(() => {
    if (!showModal) {
      setModalReady(false)
      if (draftSaveTimerRef.current) clearTimeout(draftSaveTimerRef.current)
      setAutoSaving(false)
      return
    }
    setModalReady(false)
    const ready = window.setTimeout(() => setModalReady(true), 600)
    return () => clearTimeout(ready)
  }, [showModal])

  useEffect(() => {
    if (!showModal || !modalReady || tableReadOnly) return
    if (draftSaveTimerRef.current) clearTimeout(draftSaveTimerRef.current)
    draftSaveTimerRef.current = setTimeout(() => {
      void persistDraftSilentRef.current()
    }, 1800)
    return () => {
      if (draftSaveTimerRef.current) clearTimeout(draftSaveTimerRef.current)
    }
  }, [showModal, modalReady, draftFormSnapshot, tableReadOnly])

  const flushDraftAndCloseModal = useCallback(() => {
    if (draftSaveTimerRef.current) clearTimeout(draftSaveTimerRef.current)
    void (async () => {
      if (modalReady && !tableReadOnly) await persistDraftSilentRef.current()
      setShowModal(false)
      setModalReady(false)
      setModalDevis(null)
      setTableReadOnly(false)
      modalDevisIdRef.current = undefined
      letterSourceDevisIdRef.current = undefined
      modalRapportIdRef.current = null
      setModalHint(null)
    })()
  }, [modalReady, tableReadOnly])

  const handleSaveDraft = async () => {
    if (draftSaveTimerRef.current) clearTimeout(draftSaveTimerRef.current)
    await persistDraft({ silent: false, requireNoms: true })
  }

  const handleSend = async (opts?: { whatsapp?: boolean }) => {
    if (!selectedPatient) return
    if (opts?.whatsapp && !(patientRow?.phone ?? patientDetail?.phone)?.trim()) {
      setModalError('Ajoutez un numéro de téléphone dans la fiche pour envoyer par WhatsApp.')
      return
    }
    if (draftSaveTimerRef.current) clearTimeout(draftSaveTimerRef.current)
    const status = patientRow?.status ?? patientDetail?.status
    if (!status || !canPatientHaveDevis(status)) {
      setModalError(
        'Impossible d’envoyer : le rapport médical du médecin doit d’abord être généré.',
      )
      return
    }
    if (!validateSejourNoms()) return
    if (buildPayload().lignes.length === 0) {
      setModalError('Ajoutez au moins une prestation avec une désignation.')
      return
    }
    const popup = opts?.whatsapp ? prepareWhatsAppPopup() : null
    setActionLoading(true); setModalError(null); setPageError(null)
    try {
      const payload = buildPayload()
      const r = await gestionnaireApi.upsertDevisDraft(selectedPatient, payload)
      // PDF chat = même HTML rafraîchi que l’éditeur / espace patient / médecin
      const detail = patientDetail?.id === selectedPatient
        ? patientDetail
        : (await gestionnaireApi.getPatient(selectedPatient)).patient
      const letterSourceId = letterSourceDevisIdRef.current
      const devisForPdf: Devis = {
        ...r.devis,
        lignes: payload.lignes,
        total: payload.total,
        notesSejour: payload.notesSejour,
        currency: payload.currency,
        dateValidite: payload.dateValidite,
        planningMedical: payload.planningMedical,
        customContent:
          r.devis.customContent
          ?? detail.devis?.find((d) => d.id === r.devis.id)?.customContent
          ?? (letterSourceId
            ? detail.devis?.find((d) => d.id === letterSourceId)?.customContent
            : null)
          ?? null,
      }
      const patientForPdf = {
        ...detail,
        devis: detail.devis?.some((d) => d.id === r.devis.id)
          ? detail.devis.map((d) => (d.id === r.devis.id ? devisForPdf : d))
          : [...(detail.devis ?? []), devisForPdf],
      }
      const rate = tauxEur?.tndPerEur ?? DEFAULT_TND_PER_EUR
      const letterCtx = letterContextFromGestionnairePatient(patientForPdf, devisForPdf)
      const personalized = hasPersonalizedDevisLetter(devisForPdf.customContent)
      const contentToSave = mergeDevisCustomContentOnModalSave({
        customContent: devisForPdf.customContent,
        devis: devisForPdf,
        letterContext: letterCtx,
        tndPerEur: rate,
        syncOfferTotalFromLignes: true,
        syncOfferTitleFromDevis: false,
        // Ne pas écraser les lignes ajoutées à la main dans l’éditeur.
        syncInclutExclut: !personalized,
        preserveLegacyManualOfferTotal: false,
      })
      if (!personalized) {
        await gestionnaireApi.saveDevisCustomContent(r.devis.id, contentToSave)
      }
      // Lettre perso : contenu éditeur tel quel, SAUF cases modal ajoutées / retirées
      // (inclut / exclut) qui sont appliquées et enregistrées.
      let personalizedContent: string | null | undefined = null
      if (personalized) {
        personalizedContent = applyModalInclutExclutDeltaToCustomContent({
          customContent: devisForPdf.customContent,
          devis: devisForPdf,
          letterContext: letterCtx,
          previousNotesSejour: modalBaselineNotesRef.current,
        })
        if (personalizedContent && personalizedContent !== devisForPdf.customContent) {
          await gestionnaireApi.saveDevisCustomContent(r.devis.id, personalizedContent)
          modalBaselineNotesRef.current = payload.notesSejour ?? ''
        }
      }
      const contentForPdf = personalized
        ? (personalizedContent ?? devisForPdf.customContent ?? contentToSave)
        : contentToSave
      // Harmonisation médecin / patient : la lettre utilisée pour le PDF doit être en base.
      if (!r.devis.customContent?.trim() && contentForPdf?.trim()) {
        await gestionnaireApi.saveDevisCustomContent(r.devis.id, contentForPdf)
      }
      letterSourceDevisIdRef.current = undefined
      const split = splitDevisCustomContent(contentForPdf)
      const fullHtml = await inlineHtmlImages(
        buildGestionnaireDevisExportHtml({
          devis: { ...devisForPdf, customContent: contentForPdf },
          patient: patientForPdf,
          topHtml: split.topHtml,
          botHtml: split.botHtml,
          operationTitle: split.offerTitle?.trim().startsWith('<')
            ? split.offerTitle
            : devisOfferSegmentPlainText(split.offerTitle),
          operationTotal: split.offerTotal?.trim().startsWith('<')
            ? split.offerTotal
            : (devisOfferSegmentPlainText(split.offerTotal) || split.offerTotal),
          subtitleHtml: split.offerSubtitle,
          headDescHtml: split.offerHeadDesc,
          headPriceHtml: split.offerHeadPrice,
          tndPerEur: rate,
          preserveTopHtml: personalized,
          preserveBotHtml: personalized,
          syncInclutExclut: !personalized,
        }),
      )
      const sentResult = await gestionnaireApi.sendDevis(r.devis.id, { html: fullHtml })
      if (opts?.whatsapp) {
        const opened = finishWhatsAppPopup(popup, sentResult.whatsapp?.whatsappUrl)
        if (opened) {
          feedbackSuccess(
            'WhatsApp ouvert',
            'Cliquez sur Envoyer dans WhatsApp pour transmettre le devis.',
          )
        } else {
          popup?.close()
          setModalError('Ajoutez un numéro de téléphone dans la fiche pour envoyer par WhatsApp.')
          feedbackSuccess('Devis envoyé', 'Le patient a reçu le devis (PDF joint au chat).')
        }
      } else {
        feedbackSuccess('Devis envoyé', 'Le patient a reçu le devis (PDF joint au chat).')
      }
      setSent(true); setTimeout(() => { setSent(false); setShowModal(false) }, 2000)
      setIsEditingExisting(false)
      await loadPatientDetail(selectedPatient); await loadPatients()
    } catch (e) {
      try { popup?.close() } catch { /* ignore */ }
      setModalError(apiErrorMessage(e))
    }
    finally { setActionLoading(false) }
  }

  const openDevisWhatsApp = async (devisId: string, e?: MouseEvent) => {
    e?.preventDefault()
    e?.stopPropagation()
    const popup = prepareWhatsAppPopup()
    try {
      const r = await gestionnaireApi.getDevisWhatsApp(devisId)
      if (!finishWhatsAppPopup(popup, r.whatsappUrl)) {
        toast({
          title: 'Pas de numéro WhatsApp',
          description: 'Ajoutez le téléphone de la patiente dans la fiche.',
          variant: 'error',
        })
      }
    } catch (err) {
      try { popup?.close() } catch { /* ignore */ }
      toast({
        title: 'WhatsApp impossible',
        description: err instanceof Error ? err.message : 'Erreur.',
        variant: 'error',
      })
    }
  }

  const handleRefuse = async (devisId?: string) => {
    const id = devisId ?? existingDevis?.id
    if (!id) return
    const reason = window.prompt('Motif de refus (optionnel)') ?? ''
    setActionLoading(true); setPageError(null)
    try {
      await gestionnaireApi.refuseDevis(id, { reason: reason.trim() || undefined })
      await loadPatientDetail(selectedPatient); await loadPatients()
    } catch (e) { setPageError(e instanceof Error ? e.message : 'Erreur.') }
    finally { setActionLoading(false) }
  }

  const handleAcceptDevis = async () => {
    const id = acceptDevisId
    if (!id) return
    setActionLoading(true); setPageError(null)
    try {
      await gestionnaireApi.acceptDevis(id)
      setAcceptDevisId(null)
      await invalidateCache(queryKeys.planningSejour())
      await invalidateCache(queryKeys.logistique())
      await loadPatientDetail(selectedPatient)
      await loadPatients()
      const statusAfter =
        patients.find((p) => p.id === selectedPatient)?.status ??
        patientDetail?.status ??
        ''
      const isCorrectiveAccept = isCorrectiveDevisStage(statusAfter)
      setSectionOpen('logistique', true)
      scrollToDossierSection('dossier-logistique')
      setHighlightSectionId('dossier-logistique')
      window.setTimeout(() => setHighlightSectionId(null), 4500)
      feedbackSuccess(
        'Devis accepté',
        isCorrectiveAccept
          ? 'Ancien devis → Remplacé. Mettez à jour logistique et planning (accompagnant, chambre, dates).'
          : 'Prochaine étape : complétez la logistique du séjour ci-dessous.',
      )
    } catch (e) {
      setPageError(e instanceof Error ? e.message : 'Impossible de marquer le devis comme accepté.')
    } finally {
      setActionLoading(false)
    }
  }

  const handleCancelAcceptDevis = async () => {
    const id = cancelAcceptDevisId
    if (!id) return
    setActionLoading(true)
    setPageError(null)
    try {
      await gestionnaireApi.cancelAcceptDevis(id)
      setCancelAcceptDevisId(null)
      await invalidateCache(queryKeys.planningSejour())
      await invalidateCache(queryKeys.logistique())
      await loadPatientDetail(selectedPatient)
      await loadPatients()
      feedbackSuccess(
        'Acceptation annulée',
        'Devis → Envoyé, dossier → Devis envoyé. Vous pourrez ré-accepter plus tard si le deal reprend.',
      )
    } catch (e) {
      setPageError(e instanceof Error ? e.message : 'Impossible d’annuler l’acceptation.')
    } finally {
      setActionLoading(false)
    }
  }

  const handleCustomize = async () => {
    if (!selectedPatient) return
    if (tableReadOnly && modalDevis) {
      setShowModal(false)
      setModalReady(false)
      navigate(
        `/gestionnaire/devis/${selectedPatient}/personnaliser?devisId=${encodeURIComponent(modalDevis.id)}`,
      )
      return
    }
    if (!validateSejourNoms()) return
    if (draftSaveTimerRef.current) clearTimeout(draftSaveTimerRef.current)
    setActionLoading(true); setModalError(null); setPageError(null)
    try {
      // Sauvegarder brouillon + synchroniser immédiatement le HTML lettre (inclut/exclut)
      const payload = buildPayload()
      const r = await gestionnaireApi.upsertDevisDraft(selectedPatient, payload)
      const detail = patientDetail?.id === selectedPatient
        ? patientDetail
        : (await gestionnaireApi.getPatient(selectedPatient)).patient
      const letterSourceId = letterSourceDevisIdRef.current
      const devisForSync: Devis = {
        ...r.devis,
        lignes: payload.lignes,
        total: payload.total,
        notesSejour: payload.notesSejour,
        currency: payload.currency,
        dateValidite: payload.dateValidite,
        planningMedical: payload.planningMedical,
        customContent: r.devis.customContent
          ?? detail.devis?.find((d) => d.id === r.devis.id)?.customContent
          ?? (letterSourceId
            ? detail.devis?.find((d) => d.id === letterSourceId)?.customContent
            : null)
          ?? null,
      }
      const letterCtx = letterContextFromGestionnairePatient(
        {
          ...detail,
          devis: detail.devis?.some((d) => d.id === r.devis.id)
            ? detail.devis.map((d) => (d.id === r.devis.id ? devisForSync : d))
            : [...(detail.devis ?? []), devisForSync],
        },
        devisForSync,
      )
      const savedOfferTitle = splitDevisCustomContent(devisForSync.customContent).offerTitle?.trim()
      const alreadyPersonalized = hasPersonalizedDevisLetter(devisForSync.customContent)
      const contentToSave = mergeDevisCustomContentOnModalSave({
        customContent: devisForSync.customContent,
        devis: devisForSync,
        letterContext: letterCtx,
        tndPerEur: tauxEur?.tndPerEur ?? DEFAULT_TND_PER_EUR,
        syncOfferTotalFromLignes: true,
        syncOfferTitleFromDevis: !savedOfferTitle,
        // Lettre déjà personnalisée : ne pas écraser les lignes ajoutées à la main,
        // appliquer seulement les cases modal ajoutées / retirées.
        syncInclutExclut: !alreadyPersonalized,
        previousNotesSejour: alreadyPersonalized ? modalBaselineNotesRef.current : undefined,
        preserveLegacyManualOfferTotal: false,
      })
      await gestionnaireApi.saveDevisCustomContent(r.devis.id, contentToSave)
      letterSourceDevisIdRef.current = undefined
      setShowModal(false)
      setModalReady(false)
      navigate(
        `/gestionnaire/devis/${selectedPatient}/personnaliser?devisId=${encodeURIComponent(r.devis.id)}`,
      )
    } catch (e) {
      setModalError(e instanceof Error ? e.message : 'Erreur.')
    } finally {
      setActionLoading(false)
    }
  }

  const closeDeleteDialog = () => {
    if (deleteLoading) return
    setPendingDelete(null)
    setDeleteError(null)
  }

  const requestDeleteDevis = (devisIds: string | string[]) => {
    const ids = (Array.isArray(devisIds) ? devisIds : [devisIds]).filter(Boolean)
    if (ids.length === 0) return
    setDeleteError(null)
    setPendingDelete({ kind: 'devis', devisIds: ids })
  }

  const requestRemoveFromDevisList = (patientId: string, patientName: string) => {
    setDeleteError(null)
    setPendingDelete({ kind: 'dossier', patientId, patientName })
  }

  const devisDisplayName = (
    d: { numeroDevis?: string | null; version: number },
    dossierNumber: string | null | undefined,
    patientName: string,
  ) =>
    formatDevisListName(
      dossierNumber?.trim() || getDevisDisplayNumber(d, dossierNumber) || 'Dossier',
      patientName,
      d.version,
    )

  /** Ouvre la popup de choix de version(s) à supprimer. */
  const openDeleteVersionPicker = async (
    e: MouseEvent | null,
    patientId: string,
    patientName: string,
    preferredDevisId?: string,
  ) => {
    e?.stopPropagation()
    setDeleteError(null)
    setDeletePicker({
      patientId,
      patientName,
      dossierNumber: '',
      versions: [],
      selectedIds: preferredDevisId ? [preferredDevisId] : [],
      loading: true,
    })
    try {
      const r = await gestionnaireApi.getPatient(patientId)
      const dossierNumber = r.patient.dossierNumber ?? ''
      const versions = [...(r.patient.devis ?? [])]
        .sort((a, b) => b.version - a.version || +new Date(b.dateCreation) - +new Date(a.dateCreation))
      if (versions.length === 0) {
        setDeletePicker(null)
        requestRemoveFromDevisList(patientId, patientName)
        return
      }
      if (versions.length === 1) {
        setDeletePicker(null)
        requestDeleteDevis(versions[0]!.id)
        return
      }
      const selectedIds =
        preferredDevisId && versions.some((d) => d.id === preferredDevisId)
          ? [preferredDevisId]
          : [versions[0]!.id]
      setDeletePicker({
        patientId,
        patientName,
        dossierNumber,
        versions,
        selectedIds,
        loading: false,
      })
    } catch (err) {
      setDeletePicker(null)
      setPageError(err instanceof Error ? err.message : 'Impossible de charger les versions.')
    }
  }

  const toggleDeletePickerId = (id: string) => {
    setDeletePicker((prev) => {
      if (!prev) return prev
      const has = prev.selectedIds.includes(id)
      return {
        ...prev,
        selectedIds: has
          ? prev.selectedIds.filter((x) => x !== id)
          : [...prev.selectedIds, id],
      }
    })
  }

  const confirmDeletePickerSelection = () => {
    if (!deletePicker?.selectedIds.length) return
    const ids = [...deletePicker.selectedIds]
    setDeletePicker(null)
    requestDeleteDevis(ids)
  }

  const confirmPendingDelete = async () => {
    if (!pendingDelete) return
    setDeleteLoading(true)
    setDeleteError(null)
    setActionLoading(true)
    setPageError(null)
    try {
      if (pendingDelete.kind === 'devis') {
        for (const id of pendingDelete.devisIds) {
          await gestionnaireApi.deleteDevis(id)
        }
        setShowModal(false)
        setIsEditingExisting(false)
        if (selectedPatient) await loadPatientDetail(selectedPatient)
        const n = pendingDelete.devisIds.length
        toast({
          title: n > 1 ? `${n} devis déplacés dans « Supprimés »` : 'Devis déplacé dans « Supprimés »',
          description: n > 1
            ? 'Ces versions sont retirées de l’espace patient et du chat.'
            : 'Cette version est retirée de l’espace patient et du chat.',
          variant: 'success',
        })
        await loadDeletedDevis()
      } else {
        await gestionnaireApi.updatePatientStatus(pendingDelete.patientId, 'abstention')
        if (selectedPatient === pendingDelete.patientId) goBackToList()
        toast({ title: 'Dossier retiré de la liste des devis.', variant: 'success' })
      }
      await loadPatients()
      setPendingDelete(null)
    } catch (e) {
      setDeleteError(e instanceof Error ? e.message : 'Erreur lors de la suppression.')
    } finally {
      setDeleteLoading(false)
      setActionLoading(false)
    }
  }

  const handleDeleteDevis = () => {
    if (!selectedPatient || !patientRow) return
    void openDeleteVersionPicker(
      null,
      selectedPatient,
      patientRow.user.fullName,
      modalDevis?.id ?? existingDevis?.id,
    )
  }

  const handleDeleteDevisFromList = (e: MouseEvent, patientId: string, patientName: string, devisId?: string) => {
    void openDeleteVersionPicker(e, patientId, patientName, devisId)
  }

  const handleRemoveDossierFromList = (e: MouseEvent, patientId: string, patientName: string) => {
    e.stopPropagation()
    requestRemoveFromDevisList(patientId, patientName)
  }

  const openAbstentionMessage = () => {
    setAbstentionMsgError(null)
    setAbstentionMsgOpen(true)
    const fullName = patientRow?.user.fullName ?? patientDetail?.user.fullName ?? ''
    setAbstentionMsg(applyTemplateVars(ABSTENTION_MESSAGE_FALLBACK, fullName))
    void gestionnaireApi
      .getCommunicationTemplates()
      .then((res) => {
        const tpl = res.templates.find((t) => t.key === 'abstention')
        if (!tpl?.active || !tpl.content.trim()) return
        setAbstentionMsg(applyTemplateVars(tpl.content, fullName))
      })
      .catch(() => {
        // Repli déjà appliqué
      })
  }

  const sendAbstentionMessage = async () => {
    if (!selectedPatient) return
    const contenu = abstentionMsg.trim()
    if (!contenu) {
      setAbstentionMsgError('Le message ne peut pas être vide.')
      return
    }
    setAbstentionMsgSending(true)
    setAbstentionMsgError(null)
    try {
      await chatApi.sendMessage({ patientId: selectedPatient, contenu })
      setAbstentionMsgOpen(false)
      toast({ title: 'Message envoyé à la patiente.', variant: 'success' })
    } catch (e) {
      setAbstentionMsgError(e instanceof Error ? e.message : 'Envoi impossible.')
    } finally {
      setAbstentionMsgSending(false)
    }
  }

  const openRappelDevis = (
    e: MouseEvent | null,
    patientId: string,
    patientName: string,
    devis: { id: string; numeroDevis?: string | null; version?: number },
  ) => {
    e?.stopPropagation()
    setRappelError(null)
    setRappelTarget({
      patientId,
      patientName,
      devisId: devis.id,
      numeroDevis: devis.numeroDevis,
      version: devis.version,
    })
    setRappelMsg(applyTemplateVars(DEVIS_RAPPEL_MESSAGE_FALLBACK, patientName))
    setRappelOpen(true)
    void gestionnaireApi
      .getCommunicationTemplates()
      .then((res) => {
        const tpl = res.templates.find((t) => t.key === 'devisRappel')
        if (!tpl?.active || !tpl.content.trim()) return
        setRappelMsg(applyTemplateVars(tpl.content, patientName))
      })
      .catch(() => {
        /* repli déjà appliqué */
      })
  }

  const sendRappelDevis = async () => {
    if (!rappelTarget) return
    const contenu = rappelMsg.trim()
    if (!contenu) {
      setRappelError('Le message ne peut pas être vide.')
      return
    }
    setRappelSending(true)
    setRappelError(null)
    try {
      const detail =
        patientDetail?.id === rappelTarget.patientId
          ? patientDetail
          : (await gestionnaireApi.getPatient(rappelTarget.patientId)).patient
      const devisForPdf =
        detail.devis?.find((d) => d.id === rappelTarget.devisId)
        ?? detail.devis?.find((d) => d.statut === 'envoye')
        ?? null
      if (!devisForPdf) {
        setRappelError('Aucun devis envoyé trouvé pour cette patiente.')
        return
      }
      const rate = tauxEur?.tndPerEur ?? DEFAULT_TND_PER_EUR
      const letterCtx = letterContextFromGestionnairePatient(detail, devisForPdf)
      const personalized = hasPersonalizedDevisLetter(devisForPdf.customContent)
      const contentToSave = mergeDevisCustomContentOnModalSave({
        customContent: devisForPdf.customContent,
        devis: devisForPdf,
        letterContext: letterCtx,
        tndPerEur: rate,
        syncOfferTotalFromLignes: true,
        syncOfferTitleFromDevis: false,
        syncInclutExclut: !personalized,
        preserveLegacyManualOfferTotal: false,
      })
      const contentForPdf = personalized
        ? (devisForPdf.customContent ?? contentToSave)
        : contentToSave
      const split = splitDevisCustomContent(contentForPdf)
      const fullHtml = await inlineHtmlImages(
        buildGestionnaireDevisExportHtml({
          devis: { ...devisForPdf, customContent: contentForPdf },
          patient: detail,
          topHtml: split.topHtml,
          botHtml: split.botHtml,
          operationTitle: split.offerTitle?.trim().startsWith('<')
            ? split.offerTitle
            : devisOfferSegmentPlainText(split.offerTitle),
          operationTotal: split.offerTotal?.trim().startsWith('<')
            ? split.offerTotal
            : (devisOfferSegmentPlainText(split.offerTotal) || split.offerTotal),
          subtitleHtml: split.offerSubtitle,
          headDescHtml: split.offerHeadDesc,
          headPriceHtml: split.offerHeadPrice,
          tndPerEur: rate,
          preserveTopHtml: personalized,
          preserveBotHtml: personalized,
          syncInclutExclut: !personalized,
        }),
      )
      const r = await gestionnaireApi.sendDevisRappel(devisForPdf.id, {
        contenu,
        html: fullHtml,
      })
      setRappelOpen(false)
      setRappelTarget(null)
      toast({
        title: 'Rappel envoyé',
        description: r.pdfAttached
          ? 'Message + PDF dans le chat, email envoyé à la patiente.'
          : 'Message envoyé (PDF non joint), email envoyé à la patiente.',
        variant: 'success',
      })
    } catch (e) {
      setRappelError(e instanceof Error ? e.message : 'Envoi impossible.')
    } finally {
      setRappelSending(false)
    }
  }

  const openMajRapport = () => {
    if (!patientRow) return
    setMajRapportError(null)
    setMajRapportChange('')
    setMajRapportMsg(
      applyTemplateVars(
        DEMANDE_MAJ_RAPPORT_FALLBACK,
        patientRow.user.fullName,
        patientRow.dossierNumber,
      ),
    )
    setMajRapportOpen(true)
  }

  const sendMajRapport = async () => {
    if (!patientRow) return
    const message = majRapportMsg.trim()
    const changement = majRapportChange.trim()
    if (!message) {
      setMajRapportError('Le message ne peut pas être vide.')
      return
    }
    setMajRapportSending(true)
    setMajRapportError(null)
    try {
      await gestionnaireApi.requestRapportUpdate(patientRow.id, {
        message,
        changementDemande: changement,
      })
      setMajRapportOpen(false)
      void loadPatientDetail(patientRow.id)
      feedbackSuccess(
        'Message envoyé au médecin',
        'Demande transmise au médecin.',
      )
    } catch (e) {
      setMajRapportError(e instanceof Error ? e.message : 'Envoi impossible.')
    } finally {
      setMajRapportSending(false)
    }
  }

  /* ══════ RENDER : Vue liste ══════ */
  const renderList = () => {
    const allDevisPatients = patients.filter((p) => STATUTS_DEVIS.includes(p.status))
    const kpi = {
      total:       allDevisPatients.length,
      aucun:       allDevisPatients.filter((p) => isDevisNonTraiter(p.devis)).length,
      envoye:      allDevisPatients.filter((p) => primaryDevisStatut(p.devis) === 'envoye').length,
      accepte:     allDevisPatients.filter((p) => primaryDevisStatut(p.devis) === 'accepte').length,
      abstention:  abstentionPatients.length,
    }
    const listBusy = devisFilter === 'supprime' ? deletedLoading : listLoading
    const showingDeleted = devisFilter === 'supprime'
    const refreshList = () => {
      if (showingDeleted) void loadDeletedDevis()
      else void loadPatients()
  }

  return (
    <div className="flex-1 overflow-y-auto">
      <PullToRefresh onRefresh={async () => {
        if (showingDeleted) await loadDeletedDevis()
        else await loadPatients({ silent: true })
      }}>
      <div className="max-w-5xl mx-auto px-4 sm:px-8 py-6 space-y-5">

        <PageHeader
          title="Gestion des devis"
          description="Préparez, personnalisez et envoyez les devis patients."
          actions={
            <Button variant="outline" size="sm" className="gap-1.5" onClick={refreshList} disabled={listBusy}>
              <RefreshCw className={`h-3.5 w-3.5 ${listBusy ? 'animate-spin' : ''}`} /> Actualiser
          </Button>
          }
        />

        <KpiStrip
          items={[
            { key: 'all', label: 'Total', value: listLoading ? '—' : kpi.total, tone: 'slate', active: devisFilter === 'all', onClick: () => setDevisFilter('all') },
            { key: 'aucun', label: 'Non traités', value: listLoading ? '—' : kpi.aucun, tone: 'violet', active: devisFilter === 'aucun', onClick: () => setDevisFilter('aucun') },
            { key: 'envoye', label: 'Traités', value: listLoading ? '—' : kpi.envoye, tone: 'sky', active: devisFilter === 'envoye', onClick: () => setDevisFilter('envoye') },
            { key: 'accepte', label: 'Acceptés', value: listLoading ? '—' : kpi.accepte, tone: 'emerald', active: devisFilter === 'accepte', onClick: () => setDevisFilter('accepte') },
            { key: 'abstention', label: 'Abstention', value: listLoading ? '—' : kpi.abstention, tone: 'amber', active: devisFilter === 'abstention', onClick: () => setDevisFilter('abstention') },
          ]}
        />

        {/* ── Barre de recherche + filtres ── */}
        <div className="bg-white rounded-2xl border border-slate-200 shadow-sm overflow-hidden">
          <div className="px-4 py-3.5 border-b flex flex-col sm:flex-row gap-2.5">
            <div className="relative flex-1">
              <Search className="absolute left-3.5 top-1/2 -translate-y-1/2 h-4 w-4 text-slate-400 pointer-events-none" />
              <input
                className="w-full pl-10 pr-9 py-2.5 text-sm rounded-xl border border-slate-200 bg-muted/20 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-brand-400/30 focus:border-brand-400 transition"
                placeholder={showingDeleted ? 'Rechercher nom, n° dossier, n° devis…' : 'Rechercher nom, n° dossier…'}
                value={search}
                onChange={(e) => setSearch(e.target.value)}
              />
              {search && (
                <button onClick={() => setSearch('')} className="absolute right-3 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-700">
                  <X className="h-4 w-4" />
                </button>
              )}
            </div>
            <div className="flex bg-muted/50 rounded-xl p-1 gap-0.5 w-full sm:w-auto overflow-x-auto scrollbar-none">
              {([
                { key: 'all'          as const, label: 'Tous' },
                { key: 'brouillon'    as const, label: 'Brouillon' },
                { key: 'non_consulte' as const, label: 'Non consultés' },
                { key: 'consulte'     as const, label: 'Consultés' },
              ]).map(({ key, label }) => (
                <button key={key} type="button"
                  onClick={() => setDevisFilter(key)}
                  className={`shrink-0 px-2.5 py-1.5 rounded-lg text-xs font-semibold transition-all duration-150 whitespace-nowrap ${
                    devisFilter === key ? 'bg-white shadow-sm text-foreground' : 'text-muted-foreground hover:text-foreground'
                  }`}>
                  {label}
                </button>
              ))}
          </div>
        </div>

          <div className="flex items-center justify-between px-4 py-2 bg-muted/10">
            <p className="text-xs text-muted-foreground">
              {showingDeleted ? (
                <>
                  <span className="font-semibold text-foreground">{deletedFiltered.length}</span>
                  {' '}devis supprimé{deletedFiltered.length > 1 ? 's' : ''}
                  {search ? ' (filtrés)' : ''}
                </>
              ) : devisFilter === 'accepte' ? (
                <>
                  <span className="font-semibold text-foreground">{patientsFiltered.length}</span>
                  {' '}accepté{patientsFiltered.length > 1 ? 's' : ''}
                  <> · <span className="font-semibold text-emerald-700">{accepteCounts.upcoming}</span> à venir</>
                  <> · <span className="font-semibold text-slate-600">{accepteCounts.past}</span> opérée{accepteCounts.past > 1 ? 's' : ''}</>
                  {accepteCounts.undated > 0 && (
                    <> · <span className="font-semibold text-amber-700">{accepteCounts.undated}</span> sans date</>
                  )}
                </>
              ) : (
                <>
                  <span className="font-semibold text-foreground">{patientsFiltered.length}</span> patient{patientsFiltered.length > 1 ? 's' : ''}
                  {devisFilter !== 'all' || search ? ' (filtrés)' : ''}
                </>
              )}
            </p>
            <Button variant="ghost" size="sm" className="h-7 text-xs gap-1.5" onClick={refreshList} disabled={listBusy}>
              <RefreshCw className={`h-3.5 w-3.5 ${listBusy ? 'animate-spin' : ''}`} /> Actualiser
            </Button>
      </div>

          {/* Skeleton loading */}
          {listBusy && (
            <div className="divide-y divide-border/40">
              {Array.from({ length: 5 }).map((_, k) => (
                <div key={k} className="px-5 py-4 flex items-center gap-4">
                  <Skeleton className="h-10 w-10 rounded-xl shrink-0" />
                  <div className="flex-1 space-y-2">
                    <Skeleton className="h-4 w-48 rounded" />
                    <Skeleton className="h-3 w-32 rounded" />
                  </div>
                  <Skeleton className="h-6 w-24 rounded-lg hidden sm:block" />
                </div>
              ))}
        </div>
      )}

          {/* Vide — devis supprimés */}
          {!listBusy && showingDeleted && deletedFiltered.length === 0 && (
            <EmptyState
              icon={Trash2}
              title="Aucun devis supprimé"
              description={
                search
                  ? `Aucun résultat pour « ${search} »`
                  : 'Les devis supprimés apparaissent ici. Ils sont retirés automatiquement de l’espace patient.'
              }
              actionLabel={search ? 'Effacer la recherche' : undefined}
              onAction={search ? () => setSearch('') : undefined}
            />
          )}

          {/* Vide — patients */}
          {!listBusy && !showingDeleted && patientsFiltered.length === 0 && (
            <EmptyState
              icon={FileText}
              title="Aucun patient trouvé"
              description={
                search
                  ? `Aucun résultat pour « ${search} »`
                  : devisFilter === 'abstention'
                    ? 'Aucun dossier en abstention.'
                    : devisFilter !== 'all'
                      ? 'Aucun devis dans cette catégorie'
                      : 'Les patients apparaissent ici une fois leur rapport médical généré.'
              }
              actionLabel={search || devisFilter !== 'all' ? 'Effacer les filtres' : undefined}
              onAction={
                search || devisFilter !== 'all'
                  ? () => { setSearch(''); setDevisFilter('all') }
                  : undefined
              }
            />
          )}

          {/* Liste — devis supprimés */}
          {!listBusy && showingDeleted && deletedFiltered.length > 0 && (
            <>
            <div className="divide-y divide-border/40">
              {(pageDeleted).map((d) => (
                <div
                  key={d.id}
                  className="flex items-center gap-3 px-4 sm:px-5 py-3.5 hover:bg-muted/20 transition-colors"
                >
                  <Avatar className="h-9 w-9 sm:h-10 sm:w-10 shrink-0">
                    <AvatarFallback className="bg-slate-100 text-slate-600 font-bold text-xs rounded-xl">
                      {initials(d.patient.fullName)}
                    </AvatarFallback>
                  </Avatar>
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-2 flex-wrap">
                      <p className="text-sm font-semibold text-slate-900 truncate">{d.patient.fullName}</p>
                      <span className="text-[10px] font-mono text-slate-400 bg-slate-50 border border-slate-200 px-1.5 py-0.5 rounded-md shrink-0">
                        {d.patient.dossierNumber}
                      </span>
                    </div>
                    <div className="flex items-center gap-2 mt-0.5 flex-wrap text-[11px] text-slate-400">
                      <span>{d.numeroDevis || 'Sans n°'}</span>
                      <span>·</span>
                      <span>v{d.version}</span>
                      <span>·</span>
                      <span>{formatCurrency(d.total, (d.currency as CurrencyUnit) || 'TND')}</span>
                    </div>
                  </div>
                  <div className="shrink-0 text-right">
                    <span className="inline-flex text-[11px] font-semibold px-2 py-0.5 rounded-full border bg-slate-100 text-slate-600 border-slate-200">
                      Supprimé
                    </span>
                    <p className="text-[10px] text-muted-foreground mt-1">
                      {formatDateTime(d.deletedAt)}
                    </p>
              </div>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="h-8 text-xs shrink-0"
                    onClick={() => openDetail(d.patient.id)}
                  >
                    Dossier
                    <ChevronRight className="h-3.5 w-3.5 ml-0.5" />
                  </Button>
                </div>
              ))}
            </div>
            <PaginationBar
              page={safePage}
              totalPages={totalPages}
              total={listTotal}
              pageSize={LIST_PAGE_SIZE}
              onPageChange={setPage}
            />
            </>
          )}

          {/* Liste */}
          {!listBusy && !showingDeleted && patientsFiltered.length > 0 && (
            <>
            <div className="divide-y divide-border/40">
              {pagePatients.map((p, idx) => {
              const primaryDevis = primaryDevisOf(p.devis)
              const lastDevis = primaryDevis ?? p.devis[0]
              const devisStatut = primaryDevisStatut(p.devis) ?? lastDevis?.statut
              const hasDevis = !!devisStatut
              const isRead    = !!lastDevis?.vuParPatientAt
              const today = startOfTodayLocal()
              const passage = passageDateRaw(p)
              const bucket = passageBucket(p, today)
              const month = passageMonthMeta(passage?.value)
              const globalIndex = (safePage - 1) * LIST_PAGE_SIZE + idx
              const prev = globalIndex > 0 ? patientsFiltered[globalIndex - 1] : null
              const prevBucket = prev ? passageBucket(prev, today) : null
              const prevMonth = prev ? passageMonthMeta(passageDateRaw(prev)?.value) : null
              const showBucketHeader =
                devisFilter === 'accepte' && (prev == null || prevBucket !== bucket)
              const showMonthHeader =
                devisFilter === 'accepte'
                && bucket !== 'undated'
                && !!month
                && (showBucketHeader || prevMonth?.key !== month.key)
              const bucketCount =
                bucket === 'upcoming'
                  ? accepteCounts.upcoming
                  : bucket === 'past'
                    ? accepteCounts.past
                    : accepteCounts.undated

              return (
                <div key={p.id}>
                {showBucketHeader && (
                  <div
                    className={cn(
                      'px-4 sm:px-5 py-2.5 border-b flex items-center justify-between gap-2',
                      bucket === 'upcoming' && 'bg-emerald-50/70 border-emerald-100',
                      bucket === 'past' && 'bg-slate-50 border-slate-200/80',
                      bucket === 'undated' && 'bg-amber-50/60 border-amber-100',
                    )}
                  >
                    <p
                      className={cn(
                        'text-xs font-semibold tracking-wide',
                        bucket === 'upcoming' && 'text-emerald-800',
                        bucket === 'past' && 'text-slate-600',
                        bucket === 'undated' && 'text-amber-800',
                      )}
                    >
                      {PASSAGE_BUCKET_LABEL[bucket]}
                    </p>
                    <span className="text-[11px] font-medium text-slate-500 tabular-nums">{bucketCount}</span>
                  </div>
                )}
                {showMonthHeader && month && (
                  <div className="px-4 sm:px-5 py-1.5 bg-white border-b border-border/40">
                    <p className="text-[11px] font-medium text-slate-500">{month.label}</p>
                  </div>
                )}
                <div
                  className="flex items-center gap-3 px-4 sm:px-5 py-3.5 hover:bg-muted/20 group transition-colors"
                >
                  <button
                  type="button"
                    onClick={() => openDetail(p.id)}
                    className="flex-1 min-w-0 flex items-center gap-3 text-left"
                  >
                  <Avatar className="h-9 w-9 sm:h-10 sm:w-10 shrink-0">
                    <AvatarFallback className="bg-brand-50 text-brand-700 font-bold text-xs rounded-xl">
                      {initials(p.user.fullName)}
                    </AvatarFallback>
                  </Avatar>

                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-2 flex-wrap">
                      <p className="text-sm font-semibold text-slate-900 truncate">{p.user.fullName}</p>
                      <span className="text-[10px] font-mono text-slate-400 bg-slate-50 border border-slate-200 px-1.5 py-0.5 rounded-md shrink-0">{p.dossierNumber}</span>
                  </div>
                    <div className="flex items-center gap-2 mt-0.5 flex-wrap">
                      <StatusBadge kind="dossier" value={p.status} />
                      {p.user.email && <span className="text-[11px] text-slate-400 hidden md:inline truncate max-w-[180px]">{p.user.email}</span>}
          </div>
        </div>

                  <div className="hidden sm:flex flex-col items-end gap-1 shrink-0 min-w-[170px]">
                    {devisFilter === 'accepte' ? (
                      <>
                        {passage ? (
                          <p className="text-sm font-semibold text-slate-900 tabular-nums">
                            {formatDate(passage.value)}
                          </p>
                        ) : (
                          <p className="text-sm text-amber-700/80">À renseigner</p>
                        )}
                        <p className="text-[11px] text-slate-500">
                          {passage?.kind === 'arrivee'
                            ? 'Date d’arrivée'
                            : passage
                              ? 'Date d’intervention'
                              : 'Logistique'}
                        </p>
                      </>
                    ) : (
                      <>
                        <div className="flex items-center gap-1.5">
                          {hasDevis && devisStatut
                            ? <StatusBadge kind="devis" value={devisStatut} />
                            : <span className="text-[11px] font-semibold px-2 py-0.5 rounded-full border bg-slate-100 text-slate-500 border-slate-200">Pas de devis</span>}
                          {lastDevis?.dateCreation && hasDevis && (
                            <span className="text-[10px] text-muted-foreground">· {formatDate(lastDevis.dateCreation)}</span>
                          )}
                        </div>
                        {devisStatut === 'envoye' && (
                          <span className={`flex items-center gap-1 text-[11px] font-medium ${isRead ? 'text-emerald-600' : 'text-amber-600'}`}>
                            {isRead ? 'Consulté' : 'Non consulté'}
                          </span>
                        )}
                        {devisStatut === 'accepte' && (
                          <span className="flex items-center gap-1 text-[11px] font-semibold text-emerald-600">Accepté</span>
                        )}
                        {devisStatut === 'refuse' && (
                          <span className="flex items-center gap-1 text-[11px] font-semibold text-red-500">Refusé</span>
                        )}
                        {!hasDevis && (
                          <span className="text-[11px] text-slate-400">Créer un devis →</span>
                        )}
                      </>
                    )}
                  </div>

                  <div className="sm:hidden shrink-0 text-right">
                    {devisFilter === 'accepte' ? (
                      <>
                        <p className="text-xs font-semibold text-slate-900 tabular-nums">
                          {passage ? formatDate(passage.value) : '—'}
                        </p>
                        <p className="text-[10px] text-slate-500">
                          {passage?.kind === 'arrivee' ? 'Arrivée' : passage ? 'Intervention' : 'Sans date'}
                        </p>
                      </>
                    ) : hasDevis && devisStatut ? (
                      <StatusBadge kind="devis" value={devisStatut} />
                    ) : (
                      <span className="text-[10px] font-semibold px-2 py-0.5 rounded-full border bg-slate-100 text-slate-500">Sans devis</span>
                    )}
                  </div>

                  <ChevronRight className="h-4 w-4 text-slate-300 group-hover:text-slate-500 shrink-0 transition-colors" />
                  </button>

                  {devisStatut === 'envoye' && lastDevis && (
            <button
              type="button"
                      title="Envoyer un rappel devis"
                      disabled={actionLoading || rappelSending}
                      onClick={(e) =>
                        openRappelDevis(e, p.id, p.user.fullName, {
                          id: lastDevis.id,
                          numeroDevis: lastDevis.numeroDevis,
                        })
                      }
                      className="shrink-0 h-9 w-9 rounded-xl flex items-center justify-center text-slate-400 hover:text-sky-700 hover:bg-sky-50 transition-colors disabled:opacity-50"
                    >
                      <Bell className="h-4 w-4" />
                    </button>
                  )}

                  {/* Supprimer devis OU retirer le dossier sans devis */}
                  <button
                    type="button"
                    title={lastDevis ? 'Supprimer le devis' : 'Retirer de la liste des devis'}
                    disabled={actionLoading}
                    onClick={(e) =>
                      lastDevis
                        ? handleDeleteDevisFromList(e, p.id, p.user.fullName, lastDevis.id)
                        : handleRemoveDossierFromList(e, p.id, p.user.fullName)
                    }
                    className="shrink-0 h-8 w-8 rounded-lg flex items-center justify-center text-slate-300 hover:text-destructive hover:bg-destructive/10 transition-colors disabled:opacity-50"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
              </div>
                </div>
              )
            })}
            </div>
            <PaginationBar
              page={safePage}
              totalPages={totalPages}
              total={listTotal}
              pageSize={LIST_PAGE_SIZE}
              onPageChange={setPage}
            />
            </>
          )}
        </div>

      </div>
      </PullToRefresh>
    </div>
    )
  }

  /* ══════ RENDER : Vue dossier ══════ */
  const renderDetail = () => {
    if (detailLoading && !patientRow) {
      return (
        <div className="flex-1 flex flex-col items-center justify-center gap-3 p-8">
          <RefreshCw className="h-5 w-5 text-slate-400 animate-spin" />
          <p className="text-sm text-slate-500">Chargement du dossier…</p>
        </div>
      )
    }

    if (!patientRow) {
      return (
        <div className="flex-1 flex flex-col items-center justify-center gap-4 p-8">
          <EmptyState
            icon={FileText}
            title="Dossier introuvable"
            description="Ce patient n’est plus accessible ou a été supprimé."
            actionLabel="Retour à la liste"
            onAction={goBackToList}
          />
        </div>
      )
    }

    const latestRapport = rapportsList[0] ?? null
    const latestRapportNumero = latestRapport ? (rapportsList.length) : 0
    const hasDevisForLatestRapport = Boolean(
      latestRapport &&
      devisVersions.some((d) => d.rapportId === latestRapport.id && d.statut !== 'refuse'),
    )
    const needsNewDevisFromRapport = Boolean(
      latestRapport &&
      existingDevis &&
      existingDevis.statut !== 'refuse' &&
      !hasDevisForLatestRapport,
    )

    const devisAllowed = canPatientHaveDevis(patientRow.status)
    const cancelAcceptAllowed = canCancelDevisAccept(patientRow.status)
    const correctiveStage = isCorrectiveDevisStage(patientRow.status)
    const isAbstention = patientRow.status === 'abstention'

    const showSuiviSejour = patientHasPostDevisAccepte(patientRow.status, devisVersions)
    const showPostOpSection = ['intervention', 'post_op', 'suivi_termine'].includes(patientRow.status)
    const logDocsDone = logistiqueDocumentsDoneCount(patientDetail?.logistique?.documents)
    const logEssentialsDone = logistiqueEssentialsDoneCount(patientDetail?.logistique)
    const logComplete = logistiqueIsComplete(patientDetail?.logistique)
    const planningFinalise = patientDetail?.planningSejour?.statut === 'finalise'
    const hasSubmittedForm = Boolean(patientDetail?.formulaires?.some((f) => f.status === 'submitted'))
    const hasRapport = rapportsList.length > 0
    const hasDevisEnvoye = devisVersions.some((d) => d.statut === 'envoye' || d.statut === 'accepte')

    const acceptedDevis = devisVersions.find((d) => d.statut === 'accepte') ?? null
    const rapportForConfirmation = acceptedDevis?.rapportId
      ? rapportsList.find((r) => r.id === acceptedDevis.rapportId) ?? null
      : null
    const acceptedDevisConfirmation = buildAcceptedDevisConfirmationFields(
      acceptedDevis
        ? {
            numeroDevis: acceptedDevis.numeroDevis,
            version: acceptedDevis.version,
            dossierNumber: patientRow.dossierNumber,
            rapport: rapportForConfirmation,
          }
        : null,
    )

    const dossierClos = patientRow.status === 'suivi_termine'
    const parcoursSteps: DossierParcoursStep[] = (() => {
      const steps = [
        { key: 'form', label: 'Formulaire', done: hasSubmittedForm },
        { key: 'rapport', label: 'Rapport', done: hasRapport },
        { key: 'devis', label: 'Devis', done: hasDevisEnvoye },
        { key: 'accepte', label: 'Accepté', done: showSuiviSejour },
      ]
      if (showSuiviSejour) {
        steps.push(
          { key: 'logistique', label: 'Logistique', done: dossierClos || logComplete },
          { key: 'planning', label: 'Planning', done: dossierClos || planningFinalise },
        )
      }
      if (showPostOpSection) {
        steps.push({ key: 'postop', label: 'Post-op', done: dossierClos })
      }
      if (dossierClos) {
        return steps.map((s) => ({ ...s, done: true, current: false }))
      }
      const pendingIdx = steps.findIndex((s) => !s.done)
      const currentIdx = pendingIdx === -1 ? steps.length - 1 : pendingIdx
      return steps.map((s, i) => ({ ...s, current: i === currentIdx }))
    })()

    const dossierAnchors: DossierAnchor[] = [
      { id: 'dossier-identite', label: 'Identité' },
      { id: 'dossier-formulaire', label: 'Formulaire' },
      { id: 'dossier-rapports', label: 'Rapports' },
      {
        id: 'dossier-devis',
        label: 'Historique',
        badge:
          existingDevis?.statut === 'accepte'
            ? 'Accepté'
            : existingDevis?.statut === 'envoye'
              ? 'Envoyé'
              : undefined,
      },
      {
        id: 'dossier-logistique',
        label: 'Logistique',
        badge: showSuiviSejour ? `${logEssentialsDone}/${LOGISTIQUE_ESSENTIAL_TOTAL}` : undefined,
        hidden: !showSuiviSejour,
        highlight: highlightSectionId === 'dossier-logistique',
      },
      {
        id: 'dossier-planning',
        label: 'Planning séjour',
        hidden: !showSuiviSejour,
        badge: dossierClos || planningFinalise ? 'OK' : undefined,
      },
      {
        id: 'dossier-postop',
        label: 'Suivi post-op',
        hidden: !showPostOpSection,
        badge: dossierClos ? 'Terminé' : undefined,
      },
    ]

    const handleDossierAnchorClick = (sectionId: string) => {
      const openKey =
        sectionId === 'dossier-formulaire'
          ? 'formulaire'
          : sectionId === 'dossier-rapports'
            ? 'rapports'
            : sectionId === 'dossier-devis'
              ? 'devis'
              : sectionId === 'dossier-logistique'
                ? 'logistique'
                : sectionId === 'dossier-planning'
                  ? 'planning'
                  : sectionId === 'dossier-postop'
                    ? 'postop'
                    : undefined
      if (openKey) setSectionOpen(openKey, true)
      scrollToDossierSection(sectionId, openKey)
    }

    const primaryDevisAction: {
      label: string
      intent: 'create' | 'edit-draft' | 'new-version' | 'view'
      target?: Devis | null
    } = needsNewDevisFromRapport
      ? {
          label: latestRapportNumero > 0 ? `Créer le devis R${latestRapportNumero}` : 'Créer un devis',
          intent: 'create',
        }
      : existingDevis && existingDevis.statut !== 'refuse' && existingDevis.statut !== 'remplace'
        ? existingDevis.statut === 'brouillon'
          ? { label: 'Modifier', intent: 'edit-draft', target: existingDevis }
          : existingDevis.statut === 'accepte'
            ? { label: 'Consulter', intent: 'view' as const, target: existingDevis }
          : (() => {
              const nextVer = Math.max(existingDevis.version, ...devisVersions.map((d) => d.version)) + 1
              const mcRef = getDevisDisplayNumber(existingDevis, patientRow?.dossierNumber)
              const nextRef = mcRef ? formatMcReferenceWithVersion(mcRef, nextVer) : null
              return {
                label: nextRef ? `Nouvelle version ${nextRef}` : 'Nouvelle version',
                intent: 'new-version' as const,
                target: existingDevis,
              }
            })()
        : { label: 'Créer le devis', intent: 'create' }

    const workStatusLabel = dossierClos
      ? 'Suivi terminé'
      : isAbstention
      ? 'Abstention'
      : needsNewDevisFromRapport
        ? latestRapportNumero > 1
          ? `À traiter · devis R${latestRapportNumero}`
          : 'À traiter'
        : !existingDevis || existingDevis.statut === 'refuse' || existingDevis.statut === 'remplace'
          ? rapportsList.length > 0 && devisAllowed
            ? 'À traiter'
            : dossierStatusLabel(patientRow.status, patientRow.rapportsCount ?? patientRow.rapports?.length)
          : existingDevis.statut === 'brouillon'
            ? 'Devis en cours'
            : existingDevis.statut === 'envoye'
              ? existingDevis.vuParPatientAt
                ? 'Devis envoyé · consulté'
                : 'Devis envoyé · non consulté'
              : existingDevis.statut === 'accepte'
                ? 'Accepté'
                : dossierStatusLabel(patientRow.status, patientRow.rapportsCount ?? patientRow.rapports?.length)

    return (
      <div className="flex-1 flex flex-col overflow-hidden">
        <div className="flex-1 overflow-y-auto">
          <div className="max-w-5xl mx-auto px-4 sm:px-8 py-5 sm:py-6 space-y-5 pb-14">

            <button
              onClick={goBackToList}
              className="inline-flex items-center gap-1.5 text-xs font-semibold text-slate-500 hover:text-slate-800 transition-colors"
            >
              <ArrowLeft className="h-3.5 w-3.5" />
              Retour à la liste
            </button>

            {/* Hero dossier */}
            <div className="rounded-2xl border border-slate-200/80 bg-white shadow-sm overflow-hidden">
              <div
                className="px-4 sm:px-6 pt-5 pb-4 space-y-4"
                style={{
                  background:
                    'linear-gradient(135deg, rgba(6,42,48,0.06) 0%, rgba(184,140,92,0.08) 55%, rgba(255,255,255,0.9) 100%)',
                }}
              >
                <div className="flex items-start gap-3 sm:gap-4">
                  <Avatar className="h-12 w-12 sm:h-14 sm:w-14 shrink-0 ring-2 ring-white shadow-sm">
                    <AvatarFallback className="bg-brand-100 text-brand-800 text-base sm:text-lg font-bold">
                      {initials(patientRow.user.fullName)}
                    </AvatarFallback>
                  </Avatar>
                  <div className="min-w-0 flex-1 space-y-2">
                    <h2 className="text-lg sm:text-xl font-bold text-slate-900 leading-snug">
                      {patientRow.user.fullName}
                    </h2>
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-[11px] sm:text-xs font-mono font-semibold text-brand-800 bg-white/90 border border-brand-100 px-2 py-0.5 rounded-md">
                        {patientRow.dossierNumber}
                      </span>
                      <span className="inline-flex items-center rounded-full px-2.5 py-0.5 text-[11px] font-semibold border bg-white/90 text-slate-800 border-slate-200">
                        {workStatusLabel}
                      </span>
              </div>
                  </div>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 sm:gap-3 rounded-xl border border-white/80 bg-white/70 px-3 py-2.5">
                  <div className="flex items-center gap-2 min-w-0 text-xs text-slate-700">
                    <Mail className="h-3.5 w-3.5 shrink-0 text-slate-400" />
                    <span className="truncate">{patientRow.user.email || '—'}</span>
                  </div>
                  <div className="flex items-center gap-2 min-w-0 text-xs text-slate-700">
                    <Phone className="h-3.5 w-3.5 shrink-0 text-slate-400" />
                    <span className="truncate">{patientRow.phone || '—'}</span>
                  </div>
                  <div className="flex items-center gap-2 min-w-0 text-xs text-slate-700">
                    <MapPin className="h-3.5 w-3.5 shrink-0 text-slate-400" />
                    <span className="truncate">
                      {[patientRow.ville, patientRow.pays].filter(Boolean).join(', ') || '—'}
                    </span>
                  </div>
                </div>

                <div className="flex flex-col gap-2">
                  <div className="flex flex-wrap gap-2">
                    {isAbstention ? (
                      <>
                        <Button
                          variant="brand"
                          className="gap-2 h-10 text-sm font-semibold"
                          onClick={openAbstentionMessage}
                          disabled={detailLoading}
                        >
                          <MessageSquare className="h-4 w-4" />
                          Envoyer message
                        </Button>
                        <Button
                          type="button"
                          variant="outline"
                          className="gap-1.5 h-10 text-sm border-slate-200 text-slate-800 hover:bg-slate-50 bg-white"
                          disabled={detailLoading}
                          onClick={() => openPatientChat(patientRow.id)}
                        >
                          <MessageSquare className="h-4 w-4" />
                          Ouvrir le chat
                        </Button>
                      </>
                ) : (
                  <>
                        <Button
                          variant="brand"
                          className="gap-2 h-10 text-sm font-semibold"
                          onClick={() => void openDevisTable(primaryDevisAction.intent, primaryDevisAction.target)}
                          disabled={detailLoading || (primaryDevisAction.intent !== 'view' && !devisAllowed)}
                        >
                          {primaryDevisAction.intent === 'create' || primaryDevisAction.intent === 'view'
                            ? <FileText className="h-4 w-4" />
                            : <Pencil className="h-4 w-4" />}
                          {primaryDevisAction.label}
                        </Button>
                        {existingDevis && existingDevis.statut === 'accepte' && (
                          <Button
                            type="button"
                            variant="outline"
                            className="gap-1.5 h-10 text-sm border-brand-200 text-brand-800 hover:bg-brand-50 bg-white"
                            disabled={detailLoading || !devisAllowed}
                            title={
                              correctiveStage
                                ? 'Nouvelle version. Ensuite mettez à jour logistique et planning.'
                                : undefined
                            }
                            onClick={() => void openDevisTable('new-version', existingDevis)}
                          >
                            <Pencil className="h-4 w-4" />
                            {correctiveStage ? 'Corriger le devis' : 'Nouvelle version'}
                          </Button>
                        )}
                        {existingDevis && existingDevis.statut === 'accepte' && (
                          <Button
                            type="button"
                            variant="outline"
                            className="gap-1.5 h-10 text-sm border-amber-200 text-amber-800 hover:bg-amber-50 bg-white disabled:opacity-50"
                            disabled={detailLoading || actionLoading || !cancelAcceptAllowed}
                            title={
                              cancelAcceptAllowed
                                ? 'Si la patiente annule le deal : devis → Envoyé, dossier → Devis envoyé.'
                                : 'Impossible en post-op / dossier terminé.'
                            }
                            onClick={() => setCancelAcceptDevisId(existingDevis.id)}
                          >
                            <RotateCcw className="h-4 w-4" />
                            Annuler l’acceptation
                          </Button>
                        )}
                        {existingDevis && existingDevis.statut === 'envoye' && (
                          <Button
                            type="button"
                            variant="outline"
                            className="gap-1.5 h-10 text-sm border-sky-200 text-sky-700 hover:bg-sky-50 bg-white"
                            disabled={detailLoading || rappelSending}
                            onClick={() =>
                              openRappelDevis(null, patientRow.id, patientRow.user.fullName, {
                                id: existingDevis.id,
                                numeroDevis: existingDevis.numeroDevis,
                                version: existingDevis.version,
                              })
                            }
                          >
                            <Bell className="h-4 w-4" />
                            Rappel devis
                          </Button>
                        )}
                        {existingDevis && existingDevis.statut === 'envoye' && (
                          <Button
                            type="button"
                            variant="outline"
                            className="gap-1.5 h-10 text-sm border-emerald-200 text-emerald-800 hover:bg-emerald-50 bg-white"
                            disabled={detailLoading || actionLoading}
                            onClick={() => setAcceptDevisId(existingDevis.id)}
                          >
                            <CheckCircle2 className="h-4 w-4" />
                            Devis accepté
                          </Button>
                        )}
                        <Button
                          type="button"
                          variant="outline"
                          className="gap-1.5 h-10 text-sm border-brand-200 text-brand-800 hover:bg-brand-50 bg-white"
                          disabled={detailLoading || majRapportSending}
                          onClick={openMajRapport}
                        >
                          <Stethoscope className="h-4 w-4" />
                          Écrire au Dr Chennoufi
                        </Button>
                        {existingDevis && existingDevis.statut !== 'accepte' && (
                          <Button
                            type="button"
                            variant="outline"
                            className="gap-1.5 h-10 text-sm text-destructive border-destructive/30 hover:bg-destructive/10 bg-white"
                            disabled={actionLoading}
                            onClick={() => handleDeleteDevis()}
                          >
                            <Trash2 className="h-4 w-4" />
                            Supprimer
                          </Button>
                        )}
                        <Button
                          type="button"
                          variant="outline"
                          className="gap-1.5 h-10 text-sm border-slate-200 text-slate-800 hover:bg-slate-50 bg-white"
                          disabled={detailLoading}
                          onClick={() => openPatientChat(patientRow.id)}
                        >
                          <MessageSquare className="h-4 w-4" />
                          Ouvrir le chat
                        </Button>
                      </>
                    )}
                  </div>
                  {isAbstention ? (
                    <p className="text-[11px] text-slate-500">
                      Transmettre la décision du médecin à la patiente.
                    </p>
                  ) : !devisAllowed ? (
                    <p className="text-[11px] text-amber-700">
                      {devisBlockedHint(patientRow.status)}
                    </p>
                  ) : existingDevis?.statut === 'accepte' && correctiveStage ? (
                    <p className="text-[11px] text-slate-600">
                      Contenu à changer → <span className="font-semibold">Corriger le devis</span>
                      {' '}(ré-accepter → Remplacé). Deal annulé →{' '}
                      <span className="font-semibold">Annuler l’acceptation</span>.
                    </p>
                  ) : null}
                </div>
                    </div>

              {!dossierClos && needsNewDevisFromRapport && latestRapportNumero > 0 ? (
                <div className="border-t border-amber-100 bg-amber-50/90 px-4 sm:px-6 py-3">
                  <p className="text-sm font-semibold text-amber-950">
                    Rapport R{latestRapportNumero} généré
                  </p>
                  <p className="mt-0.5 text-[13px] text-amber-900/90">
                    Créez le devis R{latestRapportNumero} : le tableau est prérempli depuis ce rapport.
                    Les devis précédents restent dans l’historique.
                  </p>
                      </div>
              ) : patientRow.status === 'rapport_modifie' ? (
                <div className="border-t border-amber-100 bg-amber-50/90 px-4 sm:px-6 py-3">
                  <p className="text-sm font-semibold text-amber-950">
                    Rapport modifié par le médecin
                  </p>
                  <p className="mt-0.5 text-[13px] text-amber-900/90">
                    Ouvrez Modifier : le brouillon lié à ce rapport reprend le forfait, les nuits et le drainage mis à jour.
                      </p>
                    </div>
              ) : null}

              <div className="border-t border-slate-200/80 px-4 sm:px-6 py-3 bg-white space-y-2">
                <div className="flex items-center gap-3 flex-wrap">
                  <span className="text-sm font-medium text-slate-600 shrink-0">Statut dossier :</span>
                  <span
                    className={cn(
                      'inline-flex items-center rounded-full px-3 py-1 text-xs font-semibold border',
                      STATUS_COLORS[patientRow.status as DossierStatus] ?? 'bg-slate-100 text-slate-700 border-slate-200',
                    )}
                  >
                    {dossierStatusLabel(patientRow.status, patientRow.rapportsCount ?? patientRow.rapports?.length)}
                  </span>
                  <div className="flex items-center gap-2 w-full sm:w-auto sm:ml-auto">
                    {isAbstention ? (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className="h-9 text-xs gap-1.5 border-emerald-200 text-emerald-700 hover:bg-emerald-50"
                        disabled={statusSaving || detailLoading}
                        onClick={() => setAbstentionDialog('reouvrir')}
                      >
                        <RotateCcw className="h-3.5 w-3.5" />
                        Réouvrir
                      </Button>
                    ) : (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className="h-9 text-xs gap-1.5 border-slate-300 text-slate-700 hover:bg-slate-50"
                        disabled={statusSaving || detailLoading}
                        onClick={() => setAbstentionDialog('classer')}
                      >
                        <Ban className="h-3.5 w-3.5" />
                        Abstention
                      </Button>
                    )}
                        </div>
                        </div>
                {statusError && (
                  <p className="text-xs text-destructive flex items-center gap-1.5">
                    <AlertCircle className="h-3.5 w-3.5 shrink-0" />
                    {statusError}
                  </p>
                )}
              </div>
            </div>

            {isAbstention && (
              <div className="relative overflow-hidden rounded-2xl border border-amber-200/80 bg-gradient-to-r from-amber-50 via-white to-slate-50 px-4 sm:px-5 py-4 shadow-sm">
                <div className="absolute left-0 top-0 bottom-0 w-1 bg-amber-500" aria-hidden />
                <div className="flex items-start gap-3 pl-1">
                  <div className="h-10 w-10 rounded-xl bg-amber-100 border border-amber-200/80 flex items-center justify-center shrink-0">
                    <Ban className="h-5 w-5 text-amber-700" />
                        </div>
                  <div className="min-w-0 space-y-1">
                    <p className="text-sm font-semibold text-slate-900">
                      Parcours interrompu — abstention médicale
                    </p>
                    <p className="text-xs sm:text-sm text-slate-600 leading-relaxed">
                      Dossier consultable. Réouverture via Patients → Abstention.
                    </p>
                  </div>
                </div>
                      </div>
                    )}

            <DossierParcoursNav
              steps={parcoursSteps}
              anchors={dossierAnchors}
              onAnchorClick={handleDossierAnchorClick}
            />

            {detailLoading && (
              <div className="space-y-3">
                <Skeleton className="h-36 w-full rounded-2xl" />
                <Skeleton className="h-24 w-full rounded-2xl" />
                <Skeleton className="h-24 w-full rounded-2xl" />
              </div>
            )}

            {!detailLoading && (
              <>
                {/* Aperçu identité — panneau toujours ouvert */}
                <section
                  id="dossier-identite"
                  className="rounded-2xl border border-slate-200/80 bg-white shadow-sm px-4 sm:px-5 py-5 scroll-mt-24"
                >
                  <div className="flex items-center gap-3 mb-4">
                    <span className="flex h-8 w-8 items-center justify-center rounded-lg bg-brand-50 text-brand-700">
                      <User className="h-4 w-4" />
                    </span>
                    <h3 className="text-sm font-semibold text-slate-900 flex-1">Identité & coordonnées</h3>
                    {!editingIdentity && (
                      <Button
                          type="button"
                        variant="outline"
                        size="sm"
                        onClick={() => { setFicheError(null); setEditingIdentity(true); setEditingFormulaire(false) }}
                      >
                        <Pencil className="h-3.5 w-3.5 mr-1.5" />
                        Modifier
                      </Button>
                    )}
                  </div>
                  {editingIdentity && patientDetail ? (
                    <IdentityFicheEditor
                      initial={{
                        fullName: patientDetail.user.fullName,
                        email: patientDetail.user.email,
                        phone: patientDetail.phone ?? '',
                        ville: patientDetail.ville ?? '',
                        pays: patientDetail.pays ?? '',
                        nationalite: patientDetail.nationalite ?? '',
                        sourceContact: patientDetail.sourceContact ?? '',
                      }}
                      saving={ficheSaving}
                      error={ficheError}
                      onCancel={() => { setEditingIdentity(false); setFicheError(null) }}
                      onSave={(v) => void handleSaveIdentity(v)}
                    />
                  ) : (
                  <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-x-6 gap-y-4">
                    {([
                      [<User key="u" className="h-3.5 w-3.5" />, 'Nom complet', patientDetail?.user.fullName],
                      [<Mail key="m" className="h-3.5 w-3.5" />, 'Email', patientDetail?.user.email],
                      [<Phone key="p" className="h-3.5 w-3.5" />, 'Téléphone', patientDetail?.phone],
                      [<MapPin key="mp" className="h-3.5 w-3.5" />, 'Ville / Pays', [patientDetail?.ville, patientDetail?.pays].filter(Boolean).join(', ') || null],
                      [<User key="n" className="h-3.5 w-3.5" />, 'Nationalité', patientDetail?.nationalite],
                      [<User key="s" className="h-3.5 w-3.5" />, 'Source', patientDetail?.sourceContact ? formatSourceConnaissanceLabel(patientDetail.sourceContact) : null],
                      [<Calendar key="c" className="h-3.5 w-3.5" />, 'Compte créé le', patientDetail?.user.createdAt ? formatDate(patientDetail.user.createdAt) : null],
                    ] as [ReactNode, string, string | null | undefined][]).map(([icon, label, value]) => (
                      <div key={label} className="flex items-start gap-2.5 min-w-0">
                        <span className="text-slate-300 mt-0.5 shrink-0">{icon}</span>
                        <div className="min-w-0">
                          <p className="text-[10px] text-slate-400 font-semibold uppercase tracking-wide">{label}</p>
                          <p className="text-sm font-medium text-slate-800 mt-0.5 break-words">
                            {value || <span className="text-slate-300">—</span>}
                          </p>
                        </div>
                      </div>
                    ))}
                      </div>
                    )}
                </section>

                <Section
                  id="dossier-formulaire"
                  icon={<ClipboardList className="h-4 w-4" />}
                  title="Formulaires médicaux"
                  count={
                    patientDetail?.formulaires?.length
                      ? 1
                      : 0
                  }
                  open={sectionOpen('formulaire', true)}
                  onOpenChange={(o) => setSectionOpen('formulaire', o)}
                >
                  {editingFormulaire ? (
                    <FormulairePayloadEditor
                      initialPayload={
                        ((patientDetail?.formulaires?.[0]?.payload ?? {}) as Record<string, unknown>)
                      }
                      saving={ficheSaving}
                      error={ficheError}
                      onCancel={() => { setEditingFormulaire(false); setFicheError(null) }}
                      onSave={(payload) => void handleSaveFormulaire(payload)}
                    />
                  ) : !patientDetail?.formulaires.length ? (
                    <div className="text-center py-4 space-y-3">
                      <p className="text-sm text-slate-400">Aucun formulaire soumis.</p>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        onClick={() => { setFicheError(null); setEditingFormulaire(true); setEditingIdentity(false) }}
                      >
                        <Pencil className="h-3.5 w-3.5 mr-1.5" />
                        Saisir le formulaire
                      </Button>
                      </div>
                  ) : (
                    <div className="space-y-6">
                      {(() => {
                        // Un seul formulaire affiché : le plus récent soumis, sinon le plus récent.
                        const sorted = [...patientDetail.formulaires].sort(
                          (a, b) => +new Date(b.createdAt) - +new Date(a.createdAt),
                        )
                        const uniqueById = sorted.filter(
                          (f, i, arr) => arr.findIndex((x) => x.id === f.id) === i,
                        )
                        const latestSubmitted = uniqueById.find((f) => f.status === 'submitted')
                        const toShow = latestSubmitted ? [latestSubmitted] : uniqueById.slice(0, 1)
                        const hiddenCount = Math.max(0, uniqueById.length - toShow.length)

                        return (
                          <>
                            {toShow.map((f) => (
                              <div key={f.id}>
                                <div className="flex items-center gap-3 mb-4 flex-wrap">
                                  <div className={`w-2.5 h-2.5 rounded-full shrink-0 ${f.status === 'submitted' ? 'bg-emerald-500' : 'bg-amber-400'}`} />
                                  <p className="text-sm font-semibold text-slate-700">
                                    Formulaire médical
                                    <span className="font-normal text-slate-400 ml-2">· {formatDate(f.createdAt)}</span>
                                  </p>
                                  <span className={`text-xs font-semibold px-2.5 py-1 rounded-full ${
                                    f.status === 'submitted' ? 'bg-emerald-50 text-emerald-700' : 'bg-amber-50 text-amber-700'
                                  }`}>
                                    {f.status === 'submitted' ? 'Soumis' : 'Brouillon'}
                                  </span>
                                  <Button
                                    type="button"
                                    variant="outline"
                                    size="sm"
                                    className="ml-auto"
                                    onClick={() => { setFicheError(null); setEditingFormulaire(true); setEditingIdentity(false) }}
                                  >
                                    <Pencil className="h-3.5 w-3.5 mr-1.5" />
                                    Modifier
                                  </Button>
                                </div>
                                <FormulairePayloadView
                                  status={f.status}
                                  submittedAt={f.submittedAt}
                                  createdAt={f.createdAt}
                                  payload={(f.payload ?? {}) as Record<string, unknown>}
                                  showStatusBanner={false}
                                  onAddFiles={(kind, files) =>
                                    handleAddFormulaireFiles((f.payload ?? {}) as Record<string, unknown>, kind, files)
                                  }
                                  onRemoveFile={(kind, fileRaw) =>
                                    handleRemoveFormulaireFile((f.payload ?? {}) as Record<string, unknown>, kind, fileRaw)
                                  }
                                />
                                {hiddenCount > 0 && (
                                  <p className="mt-3 text-xs text-slate-400">
                                    {hiddenCount} ancienne(s) version(s) masquée(s) — affichage du formulaire le plus récent uniquement.
                                  </p>
                                )}
                              </div>
                            ))}
                          </>
                        )
                      })()}
                    </div>
                  )}
                </Section>

                <Section
                  id="dossier-rapports"
                  icon={<Stethoscope className="h-4 w-4" />}
                  title="Rapports médicaux"
                  count={isAbstention ? Math.max(rapportsList.length, 1) : rapportsList.length}
                  open={sectionOpen('rapports', true)}
                  onOpenChange={(o) => setSectionOpen('rapports', o)}
                >
                  {isAbstention && (
                    <div className="rounded-xl border border-slate-200 bg-slate-50 px-4 py-4 mb-4">
                      <div className="flex items-start gap-3">
                        <div className="h-9 w-9 rounded-full bg-slate-200/80 flex items-center justify-center shrink-0">
                          <Ban className="h-4 w-4 text-slate-600" />
                        </div>
                        <div className="min-w-0">
                          <p className="text-sm font-semibold text-slate-800">
                            Décision médicale : abstention
                          </p>
                          <p className="text-sm text-slate-600 mt-1 leading-relaxed">
                            Après examen du dossier, le Dr Chennoufi a décidé de ne pas intervenir.
                            Aucun devis ne sera établi. Vous pouvez notifier la patiente par message.
                          </p>
                        </div>
                      </div>
              </div>
            )}
                  {!rapportsList.length && !isAbstention ? (
                    <p className="text-sm text-slate-400 text-center py-4">Aucun rapport disponible.</p>
                  ) : rapportsList.length > 0 ? (
                    <div className="space-y-6">
                      {rapportsList.map((r, idx) => {
                        const n = rapportsList.length - idx
                        const isLatest = idx === 0
                        return (
                        <div key={r.id}>
                          {idx > 0 && <hr className="border-slate-100 mb-6" />}
                          <div className="flex items-center gap-2 mb-4 flex-wrap">
                            <span className={`text-[11px] font-bold uppercase tracking-wide px-2 py-0.5 rounded-md border ${
                              isLatest
                                ? 'bg-brand-50 text-brand-800 border-brand-200'
                                : 'bg-slate-100 text-slate-600 border-slate-200'
                            }`}>
                              Rapport R{n}{isLatest ? ' · actuel' : ' · conservé'}
                            </span>
                            <p className="text-sm font-semibold text-slate-600">
                              {formatDate(r.createdAt)}
                            </p>
          </div>
                          <RapportView r={r} currency={currency} />
        </div>
                        )
                      })}
                    </div>
                  ) : null}
                </Section>

                <Section
                  id="dossier-devis"
                  icon={<FileText className="h-4 w-4" />}
                  title="Historique des devis"
                  count={patientDetail?.devis.length ?? 0}
                  open={sectionOpen('devis', true)}
                  onOpenChange={(o) => setSectionOpen('devis', o)}
                >
                  {!devisVersions.length ? (
                    <p className="text-sm text-slate-400 text-center py-4">Aucun devis créé.</p>
                  ) : (
                    <div className="divide-y divide-slate-100">
                      {devisVersions.map((d) => {
                        const sc = {
                          accepte:   { label: 'Accepté',   cls: 'bg-emerald-100 text-emerald-700' },
                          refuse:    { label: 'Refusé',    cls: 'bg-red-100 text-red-600' },
                          remplace:  { label: 'Remplacé',  cls: 'bg-slate-100 text-slate-600' },
                          envoye:    { label: 'Envoyé',    cls: 'bg-blue-100 text-blue-700' },
                          brouillon: { label: 'Brouillon', cls: 'bg-slate-100 text-slate-600' },
                        }[d.statut] ?? { label: d.statut, cls: 'bg-slate-100 text-slate-600' }
                        const devisName = devisDisplayName(
                          d,
                          patientRow.dossierNumber,
                          patientRow.user.fullName,
                        )
                        const linkedRapportNum = rapportNumero(rapportsList, d.rapportId)
                        return (
                          <div key={d.id} className="flex items-center gap-2 py-2 text-sm">
                            {/* Statut */}
                            <span className={`text-xs font-semibold px-2 py-0.5 rounded-full shrink-0 ${sc.cls}`}>
                              {sc.label}
                            </span>

                            {/* Nom + meta */}
                            <div className="min-w-0 flex-1">
                              <p className="text-sm font-medium text-slate-800 truncate">{devisName}</p>
                              <p className="text-xs text-slate-400">
                                v{d.version}{linkedRapportNum ? ` · R${linkedRapportNum}` : ''} · {formatDate(d.dateCreation)}
                              </p>
                            </div>

                            {/* Montant */}
                            <span className="text-sm font-bold text-slate-800 tabular-nums shrink-0">{formatCurrency(d.total, currency)}</span>

                            {/* Consulter */}
                            <Button
                              variant="ghost"
                              size="sm"
                              className="text-xs h-7 px-2.5 text-brand-700 hover:bg-brand-50 shrink-0"
                              onClick={() => void openDevisTable(d.statut === 'brouillon' ? 'edit-draft' : 'view', d)}
                              disabled={d.statut === 'brouillon' && !devisAllowed}
                            >
                              Consulter
                            </Button>

                            {/* Icônes actions */}
                            <div className="flex items-center gap-0.5 shrink-0">
                              {d.statut !== 'refuse' && (
                                <button
                                  type="button"
                                  className="h-7 w-7 flex items-center justify-center rounded-md border border-emerald-300 bg-emerald-50 text-emerald-700 hover:bg-emerald-100 transition-colors disabled:opacity-40"
                                  disabled={actionLoading || !patientRow.phone}
                                  title={patientRow.phone ? 'Envoyer par WhatsApp' : 'Ajoutez un numéro de téléphone'}
                                  onClick={() => void openDevisWhatsApp(d.id)}
                                >
                                  <WhatsAppIcon className="h-3.5 w-3.5" />
                                </button>
                              )}
                              {d.statut !== 'brouillon' && d.statut !== 'refuse' && d.statut !== 'accepte' && d.statut !== 'remplace' && (
                                <button
                                  type="button"
                                  className="h-7 w-7 flex items-center justify-center rounded-md text-slate-400 hover:text-brand-700 hover:bg-brand-50 transition-colors disabled:opacity-40"
                                  title="Nouvelle version"
                                  onClick={() => void openDevisTable('new-version', d)}
                                  disabled={!devisAllowed}
                                >
                                  <Pencil className="h-3.5 w-3.5" />
                                </button>
                              )}
                              {d.statut === 'envoye' && (
                                <>
                                  <button
                                    type="button"
                                    className="h-7 w-7 flex items-center justify-center rounded-md text-slate-400 hover:text-emerald-700 hover:bg-emerald-50 transition-colors disabled:opacity-40"
                                    title="Marquer comme accepté"
                                    onClick={() => setAcceptDevisId(d.id)}
                                    disabled={actionLoading}
                                  >
                                    <CheckCircle2 className="h-3.5 w-3.5" />
                                  </button>
                                  <button
                                    type="button"
                                    className="h-7 w-7 flex items-center justify-center rounded-md text-slate-400 hover:text-red-500 hover:bg-red-50 transition-colors disabled:opacity-40"
                                    title="Marquer comme refusé"
                                    onClick={() => void handleRefuse(d.id)}
                                    disabled={actionLoading}
                                  >
                                    <Ban className="h-3.5 w-3.5" />
                                  </button>
                                </>
                              )}
                              {d.statut === 'accepte' && (
                                <button
                                  type="button"
                                  className="h-7 w-7 flex items-center justify-center rounded-md text-slate-400 hover:text-amber-700 hover:bg-amber-50 transition-colors disabled:opacity-40"
                                  title={
                                    cancelAcceptAllowed
                                      ? 'Annuler l’acceptation (deal annulé / erreur)'
                                      : 'Impossible en post-op / dossier terminé'
                                  }
                                  onClick={() => setCancelAcceptDevisId(d.id)}
                                  disabled={actionLoading || !cancelAcceptAllowed}
                                >
                                  <RotateCcw className="h-3.5 w-3.5" />
                                </button>
                              )}
                              {d.statut !== 'accepte' && (
                                <button
                                  type="button"
                                  className="h-7 w-7 flex items-center justify-center rounded-md text-slate-300 hover:text-destructive hover:bg-destructive/5 transition-colors disabled:opacity-40"
                                  title="Supprimer"
                                  disabled={actionLoading}
                                  onClick={() => requestDeleteDevis(d.id)}
                                >
                                  <Trash2 className="h-3.5 w-3.5" />
                                </button>
                              )}
                </div>
                    </div>
                        )
                      })}
                  </div>
                  )}
                </Section>

                {showSuiviSejour && (
                  <>
                    <Section
                      id="dossier-logistique"
                      icon={<Package className="h-4 w-4" />}
                      title="Logistique du séjour"
                      count={logDocsDone}
                      open={sectionOpen('logistique', false)}
                      onOpenChange={(o) => setSectionOpen('logistique', o)}
                      highlight={highlightSectionId === 'dossier-logistique'}
                    >
                      <LogistiqueDossierSection
                        patientId={patientRow.id}
                        initialData={patientDetail?.logistique}
                        onSaved={() => void loadPatientDetail(patientRow.id)}
                        patientName={patientRow.user.fullName}
                        dossierNumber={patientRow.dossierNumber}
                        paysRetour={patientDetail?.pays}
                        numeroDevis={acceptedDevisConfirmation.numeroDevis}
                        interventionLabel={acceptedDevisConfirmation.intervention}
                        examensMedicaux={acceptedDevisConfirmation.examensMedicaux}
                      />
                    </Section>

                    <Section
                      id="dossier-planning"
                      icon={<CalendarDays className="h-4 w-4" />}
                      title="Planning séjour"
                      open={sectionOpen('planning', false)}
                      onOpenChange={(o) => setSectionOpen('planning', o)}
                    >
                      <PlanningSejourDossierSection
                        patientId={patientRow.id}
                        patientName={patientRow.user.fullName}
                        dateArrivee={patientDetail?.logistique?.dateArrivee}
                        transport={patientDetail?.logistique?.transport}
                        planning={patientDetail?.planningSejour}
                        logistiqueComplete={logComplete}
                        onOpenEditor={(id) => navigate(`/gestionnaire/planning-sejour/${id}/personnaliser`)}
                      />
                    </Section>
                    </>
                  )}

                {showPostOpSection && (
                  <Section
                    id="dossier-postop"
                    icon={<Stethoscope className="h-4 w-4" />}
                    title="Suivi post-opératoire"
                    open={sectionOpen('postop', false)}
                    onOpenChange={(o) => setSectionOpen('postop', o)}
                  >
                    <PostOpDossierSection
                      patientId={patientRow.id}
                      patientName={patientRow.user.fullName}
                      onStatusChange={(status) => {
                        setPatientDetail((prev) =>
                          prev && prev.id === patientRow.id
                            ? { ...prev, status: status as DossierStatus }
                            : prev,
                        )
                        setPatients((prev) =>
                          prev.map((p) => (p.id === patientRow.id ? { ...p, status: status as DossierStatus } : p)),
                        )
                        void loadPatients({ silent: true })
                      }}
                    />
                  </Section>
                )}
              </>

                  )}
                </div>
                      </div>
      </div>
    )
  }

  /* ══════ RENDER PRINCIPAL ══════ */
  return (
    <div className="h-[calc(100vh-5rem)] flex flex-col -mx-4 -mt-2 sm:-mx-6 sm:-mt-4 bg-slate-50">

      {/* Barre haute */}
      <div className="shrink-0 flex items-center justify-between px-4 sm:px-8 py-3 bg-white border-b border-slate-200">
        <h1 className="text-sm font-bold text-slate-900">
          {view === 'list' ? 'Gestion des devis' : 'Dossier patient'}
        </h1>
        <button
          onClick={() => { void loadPatients(); if (view === 'detail' && selectedPatient) void loadPatientDetail(selectedPatient) }}
          disabled={listLoading || detailLoading}
          className="flex items-center gap-1.5 text-xs font-medium text-slate-400 hover:text-slate-700 transition-colors disabled:opacity-50"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${(listLoading || detailLoading) ? 'animate-spin' : ''}`} />
          <span className="hidden sm:inline">Actualiser</span>
        </button>
      </div>

      {pageError && (
        <div className="shrink-0 mx-4 sm:mx-8 mt-3 flex items-center gap-2 rounded-xl border border-red-200 bg-red-50 px-4 py-2.5 text-sm text-red-700">
          <AlertCircle className="h-4 w-4 shrink-0" /> {pageError}
        </div>
      )}

      {!showModal && (view === 'list' ? renderList() : renderDetail())}

      {/* Modal devis */}
      {showModal && patientRow && (
        <DevisModal
          onClose={flushDraftAndCloseModal}
          patientName={patientRow.user.fullName}
          existingDevis={modalDevis}
          isEditing={isEditingExisting}
          title={modalTitle}
          hint={modalHint ?? undefined}
          lignes={lignes}
          addLigne={() => setLignes((p) => [...p, { description: '', quantite: 1, prixUnitaire: 0 }])}
          removeLigne={(i) => setLignes((p) => p.filter((_, idx) => idx !== i))}
          updateLigne={(i, f, v) => setLignes((p) => p.map((l, idx) => (idx === i ? { ...l, [f]: v } : l)))}
          total={total}
          cliniqueChoice={cliniqueChoice}
          setCliniqueChoice={(v) => { setCliniqueChoice(v); setCliniqueNomInvalid(false); setModalError(null) }}
          cliniqueAutre={cliniqueAutre}
          setCliniqueAutre={(v) => { setCliniqueAutre(v); setCliniqueNomInvalid(false); setModalError(null) }}
          cliniqueNuits={cliniqueNuits} setCliniqueNuits={setCliniqueNuits}
          hotelChoice={hotelChoice}
          setHotelChoice={(v) => { setHotelChoice(v); setHotelNomInvalid(false); setModalError(null) }}
          hotelAutre={hotelAutre}
          setHotelAutre={(v) => { setHotelAutre(v); setHotelNomInvalid(false); setModalError(null) }}
          hotelNuits={hotelNuits} setHotelNuits={setHotelNuits}
          nbAdultes={nbAdultes} setNbAdultes={setNbAdultes}
          nbEnfants={nbEnfants} setNbEnfants={setNbEnfants}
          dureeSejourTotale={dureeSejourTotale} setDureeSejourTotale={setDureeSejourTotale}
          notesSejour={notesSejour} setNotesSejour={setNotesSejour}
          inclutIds={inclutIds} setInclutIds={setInclutIds}
          exclutIds={exclutIds} setExclutIds={setExclutIds}
          drainageNb={drainageNb} setDrainageNb={setDrainageNb}
          contentionDetail={contentionDetail} setContentionDetail={setContentionDetail}
          sent={sent} savedDraft={savedDraft} autoSaving={autoSaving} actionLoading={actionLoading}
          onSend={() => void handleSend()}
          onWhatsApp={
            !tableReadOnly && (!modalDevis || modalDevis.statut === 'brouillon')
              ? () => void handleSend({ whatsapp: true })
              : tableReadOnly && modalDevis && (modalDevis.statut === 'envoye' || modalDevis.statut === 'accepte')
                ? () => void openDevisWhatsApp(modalDevis.id)
                : undefined
          }
          whatsAppNeedsConfirm={!tableReadOnly && (!modalDevis || modalDevis.statut === 'brouillon')}
          hasPhone={Boolean((patientRow?.phone ?? patientDetail?.phone)?.trim())}
          onSaveDraft={() => void handleSaveDraft()}
          onDelete={() => handleDeleteDevis()}
          canDelete={!!modalDevis && modalDevis.statut !== 'accepte' && !tableReadOnly}
          canSend={!tableReadOnly && (!modalDevis || modalDevis.statut === 'brouillon')}
          onCustomize={() => void handleCustomize()}
          readOnly={tableReadOnly}
          onCreateVersion={
            tableReadOnly && modalDevis && modalDevis.statut !== 'refuse'
              ? () => void openDevisTable('new-version', modalDevis)
              : undefined
          }
          createVersionLabel={(() => {
            if (!modalDevis) return 'Nouvelle version'
            const nextVer = Math.max(modalDevis.version, ...devisVersions.map((d) => d.version)) + 1
            const mcRef = getDevisDisplayNumber(modalDevis, patientRow?.dossierNumber ?? patientDetail?.dossierNumber)
            const nextRef = mcRef ? formatMcReferenceWithVersion(mcRef, nextVer) : null
            return nextRef ? `Nouvelle version ${nextRef}` : 'Nouvelle version'
          })()}
          currency={currency}
          tauxEur={tauxEur}
          formError={modalError}
          cliniqueNomInvalid={cliniqueNomInvalid}
          hotelNomInvalid={hotelNomInvalid}
        />
      )}

      <ConfirmDialog
        open={acceptDevisId !== null}
        onClose={() => {
          if (actionLoading) return
          setAcceptDevisId(null)
        }}
        title="Marquer ce devis comme accepté ?"
        description="À utiliser lorsque la patiente a confirmé par téléphone ou WhatsApp. Le dossier passera en « Devis accepté » : le planning séjour et la logistique s’ouvriront."
        confirmLabel="Devis accepté"
        confirmVariant="brand"
        loading={actionLoading}
        onConfirm={() => void handleAcceptDevis()}
        icon={
          <div className="h-11 w-11 rounded-full bg-emerald-50 border border-emerald-100 flex items-center justify-center">
            <CheckCircle2 className="h-5 w-5 text-emerald-700" />
          </div>
        }
      />

      <ConfirmDialog
        open={cancelAcceptDevisId !== null}
        onClose={() => {
          if (actionLoading) return
          setCancelAcceptDevisId(null)
        }}
        title="Annuler l’acceptation de ce devis ?"
        description="Le devis repasse en « Envoyé » et le dossier en « Devis envoyé » (ex. patiente qui annule le deal). Pour seulement modifier le contenu, utilisez « Corriger le devis »."
        confirmLabel="Annuler l’acceptation"
        confirmVariant="default"
        loading={actionLoading}
        onConfirm={() => void handleCancelAcceptDevis()}
        icon={
          <div className="h-11 w-11 rounded-full bg-amber-50 border border-amber-100 flex items-center justify-center">
            <RotateCcw className="h-5 w-5 text-amber-700" />
          </div>
        }
      />

      <ConfirmDialog
        open={abstentionDialog !== null}
        onClose={() => {
          if (statusSaving) return
          setAbstentionDialog(null)
          setStatusError(null)
        }}
        title={abstentionDialog === 'reouvrir' ? 'Réouvrir ce dossier ?' : 'Classer en abstention ?'}
        description={
          abstentionDialog === 'reouvrir'
            ? 'Le dossier reprend son suivi, au stade où il se trouvait avant l’abstention.'
            : 'Aucune intervention ne sera proposée. Vous pourrez ensuite informer la patiente. Rapports et devis restent consultables.'
        }
        confirmLabel={abstentionDialog === 'reouvrir' ? 'Réouvrir' : 'Classer en abstention'}
        confirmVariant={abstentionDialog === 'reouvrir' ? 'brand' : 'default'}
        loading={statusSaving}
        error={statusError}
        onConfirm={() => void handleConfirmAbstention()}
        icon={
          abstentionDialog === 'reouvrir' ? (
            <div className="h-11 w-11 rounded-full bg-emerald-50 border border-emerald-100 flex items-center justify-center">
              <RotateCcw className="h-5 w-5 text-emerald-700" />
            </div>
          ) : (
            <div className="h-11 w-11 rounded-full bg-slate-100 border border-slate-200 flex items-center justify-center">
              <Ban className="h-5 w-5 text-slate-600" />
            </div>
          )
        }
      />

      <ConfirmDialog
        open={pendingDelete !== null}
        onClose={closeDeleteDialog}
        title={
          pendingDelete?.kind === 'dossier'
            ? 'Retirer ce dossier de la liste ?'
            : (pendingDelete?.kind === 'devis' && pendingDelete.devisIds.length > 1)
              ? `Supprimer ${pendingDelete.devisIds.length} devis ?`
              : 'Supprimer ce devis ?'
        }
        description={
          pendingDelete?.kind === 'dossier'
            ? `${pendingDelete.patientName} sera retiré(e) de la liste des devis (classé en abstention). L’historique reste consultable dans Patients.`
            : (pendingDelete?.kind === 'devis' && pendingDelete.devisIds.length > 1)
              ? 'Ces versions iront dans « Supprimés », disparaîtront de l’espace patient et leurs PDF seront retirés du chat (les autres versions restent visibles).'
              : 'Cette version ira dans « Supprimés », disparaîtra de l’espace patient et son PDF sera retiré du chat. Les autres versions restent intactes.'
        }
        confirmLabel={
          pendingDelete?.kind === 'dossier'
            ? 'Retirer de la liste'
            : (pendingDelete?.kind === 'devis' && pendingDelete.devisIds.length > 1)
              ? `Supprimer (${pendingDelete.devisIds.length})`
              : 'Supprimer le devis'
        }
        loading={deleteLoading}
        error={deleteError}
        onConfirm={confirmPendingDelete}
        icon={
          <div className="h-11 w-11 rounded-full bg-red-50 border border-red-100 flex items-center justify-center">
            <Trash2 className="h-5 w-5 text-destructive" />
          </div>
        }
      />

      {/* Choix de la version à supprimer */}
      {deletePicker && (
        <div className="fixed inset-0 z-[100] flex items-center justify-center p-4">
                          <button
                            type="button"
            className="absolute inset-0 bg-black/50 backdrop-blur-sm"
            onClick={() => !deletePicker.loading && setDeletePicker(null)}
            aria-label="Fermer"
          />
          <div className="relative w-full max-w-lg max-h-[90vh] overflow-hidden rounded-2xl bg-white shadow-xl border border-border flex flex-col">
            <div className="flex items-center justify-between px-5 py-4 border-b border-border shrink-0">
              <div className="min-w-0">
                <p className="text-sm font-bold text-slate-900">Supprimer un devis</p>
                <p className="text-xs text-muted-foreground truncate">
                  {deletePicker.patientName} — sélectionnez une ou plusieurs versions
                </p>
              </div>
              <button
                type="button"
                className="h-8 w-8 rounded-lg flex items-center justify-center text-slate-400 hover:bg-slate-100"
                onClick={() => setDeletePicker(null)}
                disabled={deletePicker.loading}
              >
                <X className="h-4 w-4" />
                          </button>
                        </div>
            <div className="px-3 py-3 flex-1 min-h-0 overflow-y-auto space-y-1">
              {deletePicker.loading && (
                <div className="flex items-center justify-center gap-2 py-10 text-sm text-slate-400">
                  <RefreshCw className="h-4 w-4 animate-spin" />
                  Chargement des versions…
                    </div>
              )}
              {!deletePicker.loading && deletePicker.versions.map((d) => {
                const sc = {
                  accepte:   { label: 'Accepté',   cls: 'bg-emerald-100 text-emerald-700' },
                  refuse:    { label: 'Refusé',    cls: 'bg-red-100 text-red-600' },
                  remplace:  { label: 'Remplacé',  cls: 'bg-slate-100 text-slate-600' },
                  envoye:    { label: 'Envoyé',    cls: 'bg-sky-100 text-sky-700' },
                  brouillon: { label: 'Brouillon', cls: 'bg-slate-100 text-slate-600' },
                } as const
                const badge = sc[d.statut as keyof typeof sc] ?? sc.brouillon
                const selected = deletePicker.selectedIds.includes(d.id)
                const devisName = devisDisplayName(d, deletePicker.dossierNumber, deletePicker.patientName)
                return (
                  <button
                    key={d.id}
                    type="button"
                    onClick={() => toggleDeletePickerId(d.id)}
                    className={cn(
                      'w-full text-left rounded-xl border px-3.5 py-3 transition-colors',
                      selected
                        ? 'border-destructive/40 bg-red-50/80 ring-1 ring-destructive/20'
                        : 'border-transparent hover:bg-slate-50',
                    )}
                  >
                    <div className="flex items-center gap-3">
                      <span
                        className={cn(
                          'h-4 w-4 rounded border shrink-0 flex items-center justify-center',
                          selected ? 'bg-destructive border-destructive text-white' : 'border-slate-300 bg-white',
                        )}
                        aria-hidden
                      >
                        {selected ? <CheckCircle2 className="h-3 w-3" /> : null}
                      </span>
                      <div className="min-w-0 flex-1">
                        <p className="text-sm font-semibold text-slate-900 truncate">{devisName}</p>
                        <p className="text-[11px] text-slate-400 mt-0.5">
                          {formatDate(d.dateCreation)}
                          {typeof d.total === 'number' ? ` · ${formatCurrency(d.total, (d.currency as CurrencyUnit) || 'TND')}` : ''}
                        </p>
                  </div>
                      <span className={cn('shrink-0 text-[11px] font-semibold px-2 py-0.5 rounded-full', badge.cls)}>
                        {badge.label}
                      </span>
                    </div>
                  </button>
                )
              })}
            </div>
            <div className="px-4 py-3 border-t border-border flex items-center justify-end gap-2 shrink-0">
              <Button variant="ghost" onClick={() => setDeletePicker(null)} disabled={deletePicker.loading}>
                Annuler
              </Button>
              <Button
                variant="destructive"
                className="gap-1.5"
                disabled={deletePicker.loading || deletePicker.selectedIds.length === 0}
                onClick={confirmDeletePickerSelection}
              >
                <Trash2 className="h-4 w-4" />
                Continuer
                {deletePicker.selectedIds.length > 1 ? ` (${deletePicker.selectedIds.length})` : ''}
                  </Button>
                </div>
                </div>
        </div>
      )}

      {/* Message abstention → chat patient */}
      {abstentionMsgOpen && (
        <div className="fixed inset-0 z-[100] flex items-center justify-center p-4">
          <button
            type="button"
            className="absolute inset-0 bg-black/50 backdrop-blur-sm"
            onClick={() => !abstentionMsgSending && setAbstentionMsgOpen(false)}
            aria-label="Fermer"
          />
          <div className="relative w-full max-w-lg max-h-[90vh] overflow-hidden rounded-2xl bg-white shadow-xl border border-border flex flex-col">
            <div className="flex items-center justify-between px-5 py-4 border-b border-border shrink-0">
              <div className="min-w-0">
                <p className="text-sm font-bold text-slate-900">Envoyer un message</p>
                <p className="text-xs text-muted-foreground truncate">
                  {patientRow?.user.fullName ?? 'Patiente'} — modèle Communication, à adapter si besoin
                </p>
              </div>
              <button
                type="button"
                className="h-8 w-8 rounded-lg flex items-center justify-center text-slate-400 hover:bg-slate-100"
                disabled={abstentionMsgSending}
                onClick={() => setAbstentionMsgOpen(false)}
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="px-5 py-4 flex-1 min-h-0 overflow-y-auto space-y-3">
                  <Textarea
                value={abstentionMsg}
                onChange={(e) => setAbstentionMsg(e.target.value)}
                rows={14}
                className="text-sm leading-relaxed resize-y min-h-[240px]"
                disabled={abstentionMsgSending}
              />
              {abstentionMsgError && (
                <p className="text-xs text-destructive flex items-center gap-1.5">
                  <AlertCircle className="h-3.5 w-3.5 shrink-0" />
                  {abstentionMsgError}
                </p>
              )}
                </div>
            <div className="px-5 py-4 border-t border-border flex flex-col-reverse sm:flex-row gap-2 sm:justify-end shrink-0">
              <Button
                type="button"
                variant="outline"
                disabled={abstentionMsgSending}
                onClick={() => setAbstentionMsgOpen(false)}
              >
                Annuler
              </Button>
              <Button
                type="button"
                variant="brand"
                className="gap-2"
                disabled={abstentionMsgSending}
                onClick={() => void sendAbstentionMessage()}
              >
                {abstentionMsgSending ? (
                  <RefreshCw className="h-4 w-4 animate-spin" />
                ) : (
                  <Send className="h-4 w-4" />
                )}
                Envoyer à la patiente
              </Button>
            </div>
          </div>
        </div>
      )}

      {/* Rappel devis → chat + PDF dernière version envoyée */}
      {rappelOpen && rappelTarget && (
        <div className="fixed inset-0 z-[100] flex items-center justify-center p-4">
          <button
            type="button"
            className="absolute inset-0 bg-black/50 backdrop-blur-sm"
            onClick={() => !rappelSending && setRappelOpen(false)}
            aria-label="Fermer"
          />
          <div className="relative w-full max-w-lg max-h-[90vh] overflow-hidden rounded-2xl bg-white shadow-xl border border-border flex flex-col">
            <div className="flex items-center justify-between px-5 py-4 border-b border-border shrink-0">
              <div className="min-w-0">
                <p className="text-sm font-bold text-slate-900">Rappel devis</p>
                <p className="text-xs text-muted-foreground truncate">
                  {rappelTarget.patientName}
                  {rappelTarget.numeroDevis
                    ? ` — ${rappelTarget.numeroDevis}${rappelTarget.version ? ` (v${rappelTarget.version})` : ''}`
                    : ''}
                </p>
              </div>
              <button
                type="button"
                className="h-8 w-8 rounded-lg flex items-center justify-center text-slate-400 hover:bg-slate-100"
                disabled={rappelSending}
                onClick={() => setRappelOpen(false)}
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="px-5 py-4 flex-1 min-h-0 overflow-y-auto space-y-3">
              <p className="text-[12px] text-slate-500 rounded-lg border border-sky-100 bg-sky-50/80 px-3 py-2">
                Ce message sera envoyé dans le chat, accompagné du PDF de la dernière version de devis envoyée.
              </p>
                  <Textarea
                value={rappelMsg}
                onChange={(e) => setRappelMsg(e.target.value)}
                rows={14}
                className="text-sm leading-relaxed resize-y min-h-[240px]"
                disabled={rappelSending}
              />
              {rappelError && (
                <p className="text-xs text-destructive flex items-center gap-1.5">
                  <AlertCircle className="h-3.5 w-3.5 shrink-0" />
                  {rappelError}
                </p>
              )}
                </div>
            <div className="px-5 py-4 border-t border-border flex flex-col-reverse sm:flex-row gap-2 sm:justify-end shrink-0">
              <Button
                type="button"
                variant="outline"
                disabled={rappelSending}
                onClick={() => setRappelOpen(false)}
              >
                Annuler
                  </Button>
              <Button
                type="button"
                variant="brand"
                className="gap-2"
                disabled={rappelSending}
                onClick={() => void sendRappelDevis()}
              >
                {rappelSending ? (
                  <RefreshCw className="h-4 w-4 animate-spin" />
                ) : (
                        <Send className="h-4 w-4" />
                    )}
                Envoyer le rappel
                  </Button>
            </div>
          </div>
        </div>
      )}

      {/* Demande MAJ rapport → notification médecin + lien dossier */}
      {majRapportOpen && patientRow && (
        <div className="fixed inset-0 z-[100] flex items-center justify-center p-4">
          <button
            type="button"
            className="absolute inset-0 bg-black/50 backdrop-blur-sm"
            onClick={() => !majRapportSending && setMajRapportOpen(false)}
            aria-label="Fermer"
          />
          <div className="relative w-full max-w-lg max-h-[90vh] overflow-hidden rounded-2xl bg-white shadow-xl border border-border flex flex-col">
            <div className="flex items-center justify-between px-5 py-4 border-b border-border shrink-0">
              <div className="min-w-0">
                <p className="text-sm font-bold text-slate-900">Écrire au Dr Chennoufi</p>
                <p className="text-xs text-muted-foreground truncate">
                  {patientRow.user.fullName} · {patientRow.dossierNumber}
                </p>
              </div>
              <button
                type="button"
                className="h-8 w-8 rounded-lg flex items-center justify-center text-slate-400 hover:bg-slate-100"
                disabled={majRapportSending}
                onClick={() => setMajRapportOpen(false)}
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="px-5 py-4 flex-1 min-h-0 overflow-y-auto space-y-3">
              <div>
                <p className="text-xs font-semibold text-slate-800 mb-1">
                  Retour de la patiente
                </p>
                <p className="text-[11px] text-muted-foreground mb-1.5">
                  Résumez son souhait en quelques lignes. Cette note reste interne au cabinet.
                </p>
                <Textarea
                  value={majRapportChange}
                  onChange={(e) => setMajRapportChange(e.target.value)}
                  rows={4}
                  placeholder="Ex. La patiente souhaite une réduction moins importante et conserver davantage de volume."
                  className="text-sm leading-relaxed resize-y min-h-[88px]"
                  disabled={majRapportSending}
                />
              </div>
              <div>
                <p className="text-xs font-semibold text-slate-800 mb-1.5">Message au médecin</p>
                <Textarea
                  value={majRapportMsg}
                  onChange={(e) => setMajRapportMsg(e.target.value)}
                  rows={6}
                  className="text-sm leading-relaxed resize-y min-h-[120px]"
                  disabled={majRapportSending}
                />
              </div>
              {majRapportError && (
                <p className="text-xs text-destructive flex items-center gap-1.5">
                  <AlertCircle className="h-3.5 w-3.5 shrink-0" />
                  {majRapportError}
                </p>
              )}
            </div>
            <div className="px-5 py-4 border-t border-border flex flex-col-reverse sm:flex-row gap-2 sm:justify-end shrink-0">
              <Button
                type="button"
                variant="outline"
                disabled={majRapportSending}
                onClick={() => setMajRapportOpen(false)}
              >
                Annuler
                    </Button>
              <Button
                type="button"
                variant="brand"
                className="gap-2"
                disabled={majRapportSending}
                onClick={() => void sendMajRapport()}
              >
                {majRapportSending ? (
                  <RefreshCw className="h-4 w-4 animate-spin" />
                ) : (
                  <Send className="h-4 w-4" />
                )}
                Envoyer au médecin
              </Button>
                </div>
        </div>
      </div>
      )}
    </div>
  )
}
