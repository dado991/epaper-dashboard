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
  ],
});

export default router;
