;; This Source Code Form is subject to the terms of the Mozilla Public
;; License, v. 2.0. If a copy of the MPL was not distributed with this
;; file, You can obtain one at http://mozilla.org/MPL/2.0/.

(ns app.main.smallpen.viewport
  (:require
   [app.common.files.helpers :as cfh]
   [app.common.geom.rect :as grc]
   [app.common.geom.shapes.bounds :as gsb]))

(defn initial-shapes
  "A fresh, dense canvas would otherwise fit every board and mount the
  entire document at once. Explicit zoom-to-fit and saved views bypass this."
  [objects shapes]
  (let [board (when (and (> (count objects) 2000) (> (count shapes) 8))
                (first (filter #(and (cfh/frame-shape? %) (not (:hidden %))) shapes)))]
    (if board [board] shapes)))

(defn- padded-view
  [vbox zoom]
  (when (and (pos? (:width vbox 0)) (pos? (:height vbox 0)))
    (let [margin (/ 96 (max 0.01 (or zoom 1)))]
      (grc/make-rect (- (:x vbox) margin) (- (:y vbox) margin)
                     (+ (:width vbox) (* 2 margin))
                     (+ (:height vbox) (* 2 margin))))))

(defn visible-roots
  "Keep one small screen-space margin for panning. Only roots are culled,
  so masks, boolean operands and layout siblings stay together."
  [objects vbox zoom selected edition]
  (let [pinned (into #{} (keep #(cfh/get-shape-id-root-frame objects %))
                     (cond-> selected edition (conj edition)))
        bounds (padded-view vbox zoom)]
    (into #{}
          (keep (fn [{:keys [id selrect] :as shape}]
                  (when (or (contains? pinned id)
                            (contains? selected id)
                            (= id edition)
                            (and bounds
                                 (or (nil? selrect)
                                     (grc/overlaps-rects? bounds selrect)
                                     (and (or (:show-content shape) (:shadow shape) (:blur shape))
                                          (grc/overlaps-rects? bounds (gsb/get-object-bounds objects shape))))))
                    id)))
          (cfh/get-immediate-children objects))))

(defn visible-ids
  [objects roots]
  (into roots (mapcat #(cfh/get-children-ids objects %)) roots))

(defn visible-layers
  "Cull only at frame boundaries. Composite subtrees stay intact, including
  mask inputs, boolean operands and layers that contribute to frame effects."
  [objects roots vbox zoom selected edition]
  (let [bounds (padded-view vbox zoom)
        pinned (into #{} (mapcat #(cfh/get-parent-ids-seq-with-self objects %))
                     (cond-> selected edition (conj edition)))]
    (letfn [(visit [ids id]
              (let [shape (get objects id)]
                (if (and (cfh/frame-shape? shape)
                         (not (:blur shape))
                         (not (seq (:shadow shape))))
                  (reduce (fn [ids child-id]
                            (let [child (get objects child-id)]
                              (if (or (contains? pinned child-id)
                                      (nil? bounds)
                                      (nil? (:selrect child))
                                      (grc/overlaps-rects? bounds (:selrect child))
                                      (and (or (:show-content child) (seq (:shapes child))
                                               (not (zero? (or (:rotation child) 0)))
                                               (:blur child) (seq (:shadow child))
                                               (seq (:strokes child)) (= :path (:type child)))
                                           (grc/overlaps-rects? bounds (gsb/get-object-bounds objects child))))
                                (visit ids child-id)
                                ids)))
                          (conj! ids id)
                          (:shapes shape))
                  (reduce conj! (conj! ids id) (cfh/get-children-ids objects id)))))]
      (persistent! (reduce visit (transient #{}) roots)))))
