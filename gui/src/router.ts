import { createRouter, createWebHistory } from 'vue-router';

const router = createRouter({
  history: createWebHistory(),
  routes: [
    {
      path: '/setup',
      name: 'setup',
      component: () => import('./views/SetupWizard.vue'),
    },
    {
      // Post-restore credentials-only page: settings are already restored, only
      // the admin username/password need to be set.
      path: '/setup/credentials',
      name: 'set-credentials',
      component: () => import('./views/SetCredentials.vue'),
    },
    {
      path: '/login',
      name: 'login',
      component: () => import('./views/LoginView.vue'),
    },
    {
      path: '/',
      name: 'devices',
      component: () => import('./views/DeviceList.vue'),
    },
    {
      path: '/devices/new',
      name: 'device-create',
      component: () => import('./views/DeviceCreate.vue'),
    },
    {
      path: '/devices/:id/edit',
      name: 'device-edit',
      component: () => import('./views/DeviceEdit.vue'),
    },
    {
      path: '/devices/:id/schedule',
      name: 'device-schedule',
      component: () => import('./views/DeviceSchedule.vue'),
    },
    {
      path: '/widgets',
      name: 'widgets',
      component: () => import('./views/WidgetList.vue'),
    },
    {
      path: '/widgets/new',
      name: 'widget-create',
      component: () => import('./views/WidgetCreate.vue'),
    },
    {
      path: '/widgets/:id/edit',
      name: 'widget-edit',
      component: () => import('./views/WidgetEdit.vue'),
    },
    {
      path: '/dashboards',
      name: 'dashboards',
      component: () => import('./views/DashboardList.vue'),
    },
    {
      path: '/layouts',
      name: 'layouts',
      component: () => import('./views/LayoutsView.vue'),
    },
    {
      path: '/layouts/new',
      name: 'layout-new',
      component: () => import('./views/LayoutNew.vue'),
    },
    {
      path: '/layouts/new/:preset',
      name: 'layout-create',
      component: () => import('./views/LayoutCreate.vue'),
    },
    {
      path: '/layouts/:id/edit',
      name: 'layout-edit',
      component: () => import('./views/LayoutEdit.vue'),
    },
    {
      path: '/dashboards/new',
      name: 'dashboard-create',
      component: () => import('./views/DashboardCreate.vue'),
    },
    {
      path: '/dashboards/:id/edit',
      name: 'dashboard-edit',
      component: () => import('./views/DashboardEdit.vue'),
    },
    {
      path: '/events',
      name: 'events',
      component: () => import('./views/EventsView.vue'),
    },
    {
      path: '/settings',
      name: 'settings',
      component: () => import('./views/SettingsView.vue'),
    },
    {
      path: '/restore/:jobId',
      name: 'restore-progress',
      component: () => import('./views/RestoreProgress.vue'),
    },
  ],
});

export default router;
