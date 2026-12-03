import { defineGcsExtensionMessages } from '@gcs-ssc/extensions'

export const statusVisibilityMessages = defineGcsExtensionMessages({
  en: {
    heading: 'Portal status visibility',
    description: 'Select the statuses that can appear as badges in the portal. Unselected statuses stay private.',
    readOnlyDescription: 'Selected statuses can appear as badges in the portal. An Agency Manager can change these settings.',
    claim: 'Claims',
    forecast: 'Forecasts',
    application: 'Applications',
    other: 'Other forms',
    otherEligibility: 'A form needs a linked GCS record with a status to display a badge.',
    hidden: 'All statuses are private for this form type.',
    empty: 'This agency has no active statuses.',
    loading: 'Loading status visibility…',
    saving: 'Saving status visibility…',
    saved: 'Status visibility saved.',
    loadFailed: 'Could not load status visibility. Refresh to try again.',
    saveFailed: 'Could not confirm the save. Refresh to see the current settings.',
    disabled: 'Status visibility settings are unavailable.',
    save: 'Save visibility',
    refresh: 'Refresh visibility'
  },
  fr: {
    heading: 'Visibilité des statuts dans le portail',
    description: 'Sélectionnez les statuts qui peuvent s’afficher sous forme de badges dans le portail. Les statuts non sélectionnés restent privés.',
    readOnlyDescription: 'Les statuts sélectionnés peuvent s’afficher sous forme de pastilles dans le portail. Un gestionnaire de l’organisme peut modifier ces paramètres.',
    claim: 'Demandes de paiement',
    forecast: 'Prévisions',
    application: 'Demandes de financement',
    other: 'Autres formulaires',
    otherEligibility: 'Un formulaire doit être lié à un dossier de GCS qui possède un statut pour afficher une pastille.',
    hidden: 'Tous les statuts sont privés pour ce type de formulaire.',
    empty: 'Cet organisme n’a aucun statut actif.',
    loading: 'Chargement des paramètres de visibilité…',
    saving: 'Enregistrement des paramètres de visibilité…',
    saved: 'Les paramètres de visibilité ont été enregistrés.',
    loadFailed: 'Impossible de charger les paramètres de visibilité. Actualisez pour réessayer.',
    saveFailed: 'Impossible de confirmer l’enregistrement. Actualisez pour consulter les paramètres actuels.',
    disabled: 'Les paramètres de visibilité sont indisponibles.',
    save: 'Enregistrer la visibilité',
    refresh: 'Actualiser la visibilité'
  }
})
