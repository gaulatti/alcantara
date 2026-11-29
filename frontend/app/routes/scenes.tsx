import { AlertContainer, Button, Card, Empty, Input, Modal, SectionHeader, Select, showAlert } from '@gaulatti/bleecker';
import type { ColumnDef, SortState } from '@gaulatti/bleecker';
import { Plus } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router';
import type { Route } from './+types/scenes';
import { apiUrl } from '../utils/apiBaseUrl';
import { AppPage } from '../components/AppPage';
import { LibraryList, LibraryRowActions } from '../components/library/LibraryList';
import type { LibraryStatus } from '../components/library/LibraryList';
import { SceneSourceField, sourceNeed } from '../components/sources/SceneSourceField';
import { useGlobalProgramId } from '../utils/globalProgram';

interface LayoutSummary {
  id: number;
  name: string;
  componentType?: string;
}

interface SceneSummary {
  id: number;
  name: string;
  layoutId: number;
  layout: LayoutSummary;
  externalSourceId?: string | null;
}

export function meta({}: Route.MetaArgs) {
  return [{ title: 'Scenes - TV Broadcast' }, { name: 'description', content: 'Create, edit, and delete scenes' }];
}

export default function ScenesAdmin() {
  const navigate = useNavigate();
  const [scenes, setScenes] = useState<SceneSummary[]>([]);
  const [layouts, setLayouts] = useState<LayoutSummary[]>([]);
  const [status, setStatus] = useState<LibraryStatus>('loading');

  const [showModal, setShowModal] = useState(false);
  const [editingScene, setEditingScene] = useState<SceneSummary | null>(null);
  const [nameInput, setNameInput] = useState('');
  const [layoutIdInput, setLayoutIdInput] = useState<number | null>(null);
  const [sourceIdInput, setSourceIdInput] = useState('');
  const [error, setError] = useState('');
  const [isSaving, setIsSaving] = useState(false);

  const fetchScenes = async () => {
    const res = await fetch(apiUrl('/scenes'));
    if (!res.ok) {
      throw new Error(`Failed to fetch scenes: ${res.status}`);
    }
    const payload = (await res.json()) as SceneSummary[];
    setScenes(payload);
  };

  const fetchLayouts = async () => {
    const res = await fetch(apiUrl('/layouts'));
    if (!res.ok) {
      throw new Error(`Failed to fetch layouts: ${res.status}`);
    }
    const payload = (await res.json()) as LayoutSummary[];
    setLayouts(payload);
  };

  const load = async () => {
    setStatus('loading');
    try {
      await Promise.all([fetchScenes(), fetchLayouts()]);
      setStatus('ready');
    } catch (err) {
      console.error('Failed to load scenes admin data:', err);
      setStatus('error');
    }
  };

  useEffect(() => {
    void load();
  }, []);

  const [sort, setSort] = useState<SortState>({ field: 'name', order: 'asc' });

  // The default layout is the first one; it is passed to the create handler where that handler is rendered.
  const defaultLayout = layouts.at(0);
  const openCreateModal = (layoutId: number) => {
    setEditingScene(null);
    setNameInput('');
    setLayoutIdInput(layoutId);
    setSourceIdInput('');
    setError('');
    setShowModal(true);
  };
  const createScene = defaultLayout ? () => openCreateModal(defaultLayout.id) : undefined;

  const openEditModal = (scene: SceneSummary) => {
    setEditingScene(scene);
    setNameInput(scene.name);
    setLayoutIdInput(scene.layoutId);
    setSourceIdInput(scene.externalSourceId ?? '');
    setError('');
    setShowModal(true);
  };

  const closeModal = () => {
    setShowModal(false);
    setEditingScene(null);
    setNameInput('');
    setLayoutIdInput(null);
    setSourceIdInput('');
    setError('');
  };

  const [programId] = useGlobalProgramId();
  const need = sourceNeed(layouts.find((layout) => layout.id === layoutIdInput)?.componentType);

  const addToShow = async (sceneId: number): Promise<{ ok: true } | { ok: false; reason: string }> => {
    try {
      const res = await fetch(apiUrl(`/program/${encodeURIComponent(programId)}/scenes`), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sceneId })
      });
      if (res.ok) return { ok: true };
      const text = await res.text();
      let reason = `HTTP ${res.status}`;
      try {
        const message = (JSON.parse(text) as { message?: unknown }).message;
        if (typeof message === 'string' && message) reason = message;
      } catch {
        if (text) reason = text;
      }
      return { ok: false, reason };
    } catch {
      return { ok: false, reason: 'the connection failed' };
    }
  };

  const saveScene = async () => {
    const normalizedName = nameInput.trim();
    if (!normalizedName) {
      setError('Scene name is required.');
      return;
    }
    if (!layoutIdInput) {
      setError('Select a layout.');
      return;
    }
    if (need === 'required' && !sourceIdInput) {
      setError('Choose an external source.');
      return;
    }

    setIsSaving(true);
    try {
      const isEditing = !!editingScene;
      const endpoint = isEditing ? apiUrl(`/scenes/${editingScene.id}`) : apiUrl('/scenes');
      const method = isEditing ? 'PUT' : 'POST';
      // A layout that shows no video stream keeps no source: a left-over one would still gate the scene's TAKE.
      const externalSourceId = need ? sourceIdInput || null : null;
      const sourceChanged = externalSourceId !== (editingScene?.externalSourceId ?? null);

      const res = await fetch(endpoint, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: normalizedName,
          layoutId: layoutIdInput,
          ...(sourceChanged ? { externalSourceId } : {})
        })
      });

      if (!res.ok) {
        const text = await res.text();
        throw new Error(text || `HTTP ${res.status}`);
      }

      // A new scene joins the show selected in the top bar, so it is in that show's Sources on TV control at once
      // (the owner could not find a scene that was left out of Program Scenes). A refusal is said, never hidden.
      const added = isEditing ? null : await addToShow(((await res.json()) as { id: number }).id);

      await fetchScenes();
      closeModal();
      if (added === null || added.ok) {
        showAlert(isEditing ? 'Scene updated.' : `Scene created and added to ${programId}.`, 'success');
      } else {
        showAlert(
          `Scene created, but it was not added to ${programId}: ${added.reason}. Add it under Shows → Program Scenes.`,
          'error'
        );
      }
    } catch (err) {
      console.error('Failed to save scene:', err);
      setError('Failed to save scene.');
      showAlert('Failed to save scene.', 'error');
    } finally {
      setIsSaving(false);
    }
  };

  const deleteScene = async (scene: SceneSummary) => {
    try {
      const res = await fetch(apiUrl(`/scenes/${scene.id}`), {
        method: 'DELETE'
      });
      if (!res.ok) {
        const text = await res.text();
        throw new Error(text || `HTTP ${res.status}`);
      }

      await fetchScenes();
      showAlert('Scene deleted.', 'success');
    } catch (err) {
      console.error('Failed to delete scene:', err);
      showAlert('Failed to delete scene.', 'error');
      throw err;
    }
  };

  const columns: ColumnDef<SceneSummary>[] = [
    { key: 'name', header: 'Name', className: 'font-medium text-text-primary' },
    {
      key: 'layout',
      header: 'Scene template',
      sortable: false,
      className: 'text-text-secondary',
      cell: (scene) => scene.layout?.name || `#${scene.layoutId}`
    },
    {
      key: 'actions',
      header: '',
      sortable: false,
      cell: (scene) => (
        <LibraryRowActions
          name={scene.name}
          primary={{ label: 'Edit', onSelect: () => openEditModal(scene) }}
          onDelete={() => deleteScene(scene)}
          deleteTitle={`Delete scene "${scene.name}"?`}
        />
      )
    }
  ];

  return (
    <AppPage width='wide'>
      <AlertContainer />
      <div className='mx-auto max-w-6xl space-y-6'>
        <div className='flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between'>
          <SectionHeader title='Scenes' description='Create and manage scenes.' />
          <div className='flex flex-wrap items-center gap-3'>
            <Button onClick={createScene} disabled={!createScene}>
              <Plus size={16} />
              Create Scene
            </Button>
          </div>
        </div>

        {status === 'ready' && layouts.length === 0 ? (
          <Card>
            <Empty
              title='Create a layout first'
              description='Scenes require a layout. Create at least one layout before creating scenes.'
              action={<Button onClick={() => navigate('/layouts')}>Go to scene templates</Button>}
            />
          </Card>
        ) : (
          <LibraryList
            caption='Scenes'
            columns={columns}
            data={scenes}
            getRowKey={(scene) => String(scene.id)}
            status={status}
            onRetry={() => void load()}
            errorTitle='Failed to load scenes'
            empty={{ title: 'No scenes yet', description: 'Create your first scene.', action: createScene ? <Button onClick={createScene}>Create Scene</Button> : null }}
            sort={sort}
            onSortChange={setSort}
          />
        )}

        <Modal isOpen={showModal} onClose={closeModal} title={editingScene ? 'Edit Scene' : 'Create Scene'}>
          <div className='space-y-5'>
            <div>
              <label className='mb-2 block text-sm font-medium text-text-primary dark:text-text-primary'>Scene Name</label>
              <Input
                value={nameInput}
                onChange={(e) => {
                  setNameInput(e.target.value);
                  if (error) setError('');
                }}
                placeholder='Morning Headlines'
                error={!!error}
                autoFocus
              />
            </div>

            <div>
              <label className='mb-2 block text-sm font-medium text-text-primary dark:text-text-primary'>Layout</label>
              <Select
                value={layoutIdInput ? String(layoutIdInput) : ''}
                onChange={(val) => {
                  const numeric = Number(val);
                  setLayoutIdInput(Number.isFinite(numeric) && numeric > 0 ? numeric : null);
                  if (error) setError('');
                }}
                placeholder='Select template'
                options={layouts.map((l) => ({ value: String(l.id), label: l.name }))}
              />
            </div>

            {need ? (
              <SceneSourceField
                required={need === 'required'}
                value={sourceIdInput}
                onChange={(id) => {
                  setSourceIdInput(id);
                  if (error) setError('');
                }}
              />
            ) : null}

            {editingScene ? null : (
              <p className='text-sm text-text-secondary'>
                It is added to <span className='font-medium text-text-primary'>{programId}</span> and appears in its Sources on TV control.
              </p>
            )}

            {error ? <p className='text-sm text-terracotta'>{error}</p> : null}

            <div className='flex justify-end gap-3'>
              <Button variant='secondary' onClick={closeModal} disabled={isSaving}>
                Cancel
              </Button>
              <Button onClick={saveScene} disabled={isSaving}>
                {isSaving ? 'Saving...' : editingScene ? 'Update Scene' : 'Create Scene'}
              </Button>
            </div>
          </div>
        </Modal>
      </div>
    </AppPage>
  );
}
