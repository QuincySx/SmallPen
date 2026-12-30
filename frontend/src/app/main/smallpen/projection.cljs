;; This Source Code Form is subject to the terms of the Mozilla Public
;; License, v. 2.0. If a copy of the MPL was not distributed with this
;; file, You can obtain one at http://mozilla.org/MPL/2.0/.

(ns app.main.smallpen.projection
  (:require
   [app.common.features :as features]
   [app.common.files.tokens :as cfo]
   [app.common.types.file :as ctf]
   [app.common.uuid :as uuid]
   [app.main.smallpen.projection.assets :refer [asset-library
                                                project-color-library
                                                project-media-library
                                                project-typography-library]]
   [app.main.smallpen.projection.common :refer [component-index lookup]]
   [app.main.smallpen.projection.components :refer [project-component-sets
                                                    project-located-components]]
   [app.main.smallpen.projection.components-page :refer [components-page-layout
                                                         project-components-page
                                                         variant-steps]]
   [app.main.smallpen.projection.pages :refer [canvas-directory-entry canvas-steps project-canvas]]
   [app.main.smallpen.projection.shapes :as shapes]
   [app.main.smallpen.projection.tokens :refer [default-token-library
                                                project-token-library
                                                token-library]]
   [app.main.smallpen.tasks :as tasks]
   [beicon.v2.core :as rx]))

(def project-render-tree shapes/project-render-tree)

(defn- screen-index
  [snapshot]
  (into {}
        (keep (fn [entry]
                (when-let [screen (lookup (:entries snapshot) entry)]
                  [(:id screen) screen])))
        (get-in snapshot [:manifest :entries :screens])))

(defn project-pages-progressively
  [snapshot page-ids]
  (let [screens    (screen-index snapshot)
        components (component-index snapshot)
        canvases   (get-in snapshot [:runtime :canvases])]
    (->> canvases
         (remove :deferred)
         (filter #(or (nil? page-ids) (contains? page-ids (:pageId %))))
         (mapcat #(canvas-steps snapshot components screens %))
         (tasks/run-steps {:pages {}})
         (rx/map :pages))))

(defn prepare-components
  [snapshot]
  (let [layout (components-page-layout snapshot)]
    (if (and (get-in snapshot [:runtime :componentsPage]) (seq (:blocks layout)))
      (->> (variant-steps snapshot (component-index snapshot) layout)
           (tasks/run-steps {})
           (rx/map #(assoc layout :prepared-variants %)))
      (rx/of layout))))

(defn project-snapshot
  [snapshot {:keys [file-id libraries project-id prepared-pages prepared-layout]}]
  (let [snapshot   (assoc snapshot :libraries (or libraries []))
        manifest   (:manifest snapshot)
        components (component-index snapshot)
        layout     (or prepared-layout (components-page-layout snapshot))
        assets     (asset-library snapshot)
        library    (token-library snapshot)
        tokens-lib (if (some? library)
                     (project-token-library snapshot library)
                     (default-token-library))
        screens    (screen-index snapshot)
        screen-pages (mapv #(if (:deferred %)
                              (canvas-directory-entry %)
                              (or (get prepared-pages (uuid/parse* (:pageId %)))
                                  (project-canvas snapshot components screens %)))
                           (get-in snapshot [:runtime :canvases]))
        pages    (cond-> screen-pages
                   (and (some? (-> snapshot :runtime :componentsPage))
                        (seq (:blocks layout)))
                   (conj (project-components-page snapshot
                                                  components
                                                  layout)))
        data     (-> (ctf/make-file-data file-id nil)
                     (cond-> (:baseFontSize manifest)
                       (ctf/set-base-font-size (:baseFontSize manifest)))
                     (assoc :pages (mapv :id pages))
                     (assoc :pages-index (into {} (map (juxt :id identity)) pages))
                     (assoc :components
                            (merge (project-located-components snapshot components)
                                   (project-component-sets snapshot (:blocks layout))))
                     (cond-> (some? assets)
                       (assoc :colors
                              (project-color-library snapshot
                                                     (:colors assets))
                              :media
                              (project-media-library snapshot
                                                     (:media assets))
                              :typographies
                              (project-typography-library
                               snapshot
                               (:typographies assets))))
                     (assoc :tokens-lib tokens-lib
                            :tokens-status (cfo/make-tokens-status-from-lib tokens-lib))
                     (assoc :plugin-data
                            {:smallpen
                             {"locator" (:locator snapshot)
                              "package-id" (:packageId manifest)
                              "revision" (:revision snapshot)}}))
        file     (-> (ctf/make-file
                      {:id file-id
                       :project-id project-id
                       :name (:name manifest)
                       :features features/default-features
                       :metadata {:generated-by "smallpen"}}
                      :create-page false)
                     (assoc :backend :smallpen)
                     (assoc :permissions
                            {:type :membership
                             :is-owner true
                             :is-admin true
                             :can-edit (not (true? (get-in snapshot
                                                           [:packageStatus
                                                            :readOnly])))
                             :can-read true
                             :is-logged true})
                     (assoc :data data))]
    {:file file
     :runtime (:runtime snapshot)}))
